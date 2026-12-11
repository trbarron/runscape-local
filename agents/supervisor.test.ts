import { expect, test } from 'bun:test';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { processAlive, readJson } from './runtime-health';

const DUMMY_ORCHESTRATOR = `
import { writeJson } from './runtime-health';
const health = { pid: process.pid, supervisorPid: Number(process.env.RASCALS_SUPERVISOR_PID), at: Date.now(), startedAt: Date.now(), phase: 'running', run: 'isolated-test', bots: ['fixture'] };
const pulse = () => { health.at = Date.now(); writeJson('agents/state/controller-heartbeat.json', health); };
pulse();
setInterval(pulse, 100);
process.on('SIGTERM', () => { health.phase = 'stopped'; pulse(); process.exit(0); });
`;

function makeSandbox() {
    const dir = mkdtempSync(join(tmpdir(), 'rascals-supervisor-'));
    mkdirSync(join(dir, 'agents/state'), { recursive: true });
    symlinkSync(join(import.meta.dir, '..', 'rs-sdk'), join(dir, 'rs-sdk'));
    for (const file of ['supervisor.ts', 'runtime-health.ts']) copyFileSync(join(import.meta.dir, file), join(dir, 'agents', file));
    writeFileSync(join(dir, 'agents/orchestrator.ts'), DUMMY_ORCHESTRATOR);
    return dir;
}

test('supervision replaces a killed controller and reclaims its child after supervisor loss', async () => {
    const dir = makeSandbox();
    const launch=()=>Bun.spawn([process.execPath,join(dir,'agents/supervisor.ts')],{cwd:dir,stdout:'ignore',stderr:'ignore'});
    let supervisor=launch();const children=new Set<number>();
    const health=()=>readJson<{pid:number}>(join(dir,'agents/state/controller-heartbeat.json'));
    const wait=async(check:()=>boolean)=>{const end=Date.now()+20_000;while(!check()&&Date.now()<end)await Bun.sleep(50);expect(check()).toBe(true)};
    try {
        await wait(()=>!!health());const first=health()!.pid;children.add(first);
        process.kill(first,'SIGKILL');
        await wait(()=>!!health() && health()!.pid!==first);const second=health()!.pid;children.add(second);
        expect(processAlive(first)).toBe(false);
        supervisor.kill('SIGKILL');await supervisor.exited;
        expect(processAlive(second)).toBe(true);
        supervisor=launch();
        await wait(()=>!!health() && health()!.pid!==second);children.add(health()!.pid);
        expect(processAlive(second)).toBe(false);
        const events=readFileSync(join(dir,'agents/runs/supervisor.jsonl'),'utf8');
        expect(events).toContain('controller-exited');
        expect(events).toContain('orphan-controller-stop');
        supervisor.kill('SIGTERM');expect(await supervisor.exited).toBe(0);
    } finally {
        supervisor.kill('SIGKILL');await supervisor.exited;
        for(const pid of children)if(processAlive(pid))process.kill(pid,'SIGKILL');
        rmSync(dir,{recursive:true,force:true});
    }
},60_000);

test('recovers using immutable browserClosedAt even when heartbeat advanced past .sav mtimes', async () => {
    const dir = makeSandbox();
    const savesDir = join(dir, 'data/players/main');
    mkdirSync(savesDir, { recursive: true });
    // Mirror the Nov 10 outage: browser closed at T0, bots saved at T0+60s, heartbeat
    // kept pulsing until T0+150s before SIGKILL.
    const t0 = Date.now() - 200_000;
    const saveTime = new Date(t0 + 60_000);
    for (const bot of ['bram', 'wren']) {
        const f = join(savesDir, `${bot}.sav`);
        writeFileSync(f, 'saved');
        utimesSync(f, saveTime, saveTime);
    }
    writeFileSync(
        join(dir, 'agents/state/controller-heartbeat.json'),
        JSON.stringify({
            pid: 999999,
            supervisorPid: 999998,
            startedAt: t0 - 60_000,
            browserClosedAt: t0,
            at: t0 + 150_000,
            phase: 'stopping',
            run: 'isolated-test',
            bots: ['bram', 'wren'],
            browserEndpoint: 'ws://127.0.0.1:1/devtools/browser/unreachable',
        }),
    );
    const gateway = Bun.serve({
        port: 0,
        fetch: () => Response.json({ status: 'dead' }),
    });
    const supervisor = Bun.spawn([process.execPath, join(dir, 'agents/supervisor.ts')], {
        cwd: dir,
        env: { ...process.env, GATEWAY_URL: `http://127.0.0.1:${gateway.port}` },
        stdout: 'ignore',
        stderr: 'ignore',
    });
    const health = () => readJson<{ pid: number }>(join(dir, 'agents/state/controller-heartbeat.json'));
    const wait = async (check: () => boolean) => {
        const end = Date.now() + 15_000;
        while (!check() && Date.now() < end) await Bun.sleep(50);
        expect(check()).toBe(true);
    };
    try {
        await wait(() => !!health() && health()!.pid !== 999999);
        const events = readFileSync(join(dir, 'agents/runs/supervisor.jsonl'), 'utf8');
        expect(events).toContain('recovery-saves-verified');
        expect(events).not.toContain('recovery-blocked');
        supervisor.kill('SIGTERM');
        expect(await supervisor.exited).toBe(0);
    } finally {
        const h = health();
        supervisor.kill('SIGKILL');
        await supervisor.exited;
        if (h && h.pid !== 999999 && processAlive(h.pid)) process.kill(h.pid, 'SIGKILL');
        gateway.stop(true);
        rmSync(dir, { recursive: true, force: true });
    }
}, 30_000);

test('stale supervisor.lock reclamation grants exclusive ownership to at most one supervisor', async () => {
    const dir = makeSandbox();
    mkdirSync(join(dir, 'agents/state/supervisor.lock'), { recursive: true });
    writeFileSync(join(dir, 'agents/state/supervisor.lock/pid'), '999999');

    const procs = Array.from({ length: 5 }, () =>
        Bun.spawn([process.execPath, join(dir, 'agents/supervisor.ts')], { cwd: dir, stdout: 'ignore', stderr: 'ignore' }),
    );
    const exited = new Map<number, number>();
    for (const p of procs) p.exited.then(code => exited.set(p.pid, code));

    try {
        const deadline = Date.now() + 10_000;
        while (exited.size < 4 && Date.now() < deadline) await Bun.sleep(50);
        const alive = procs.filter(p => !exited.has(p.pid));
        expect(alive).toHaveLength(1);
        const ownerPid = Number(readFileSync(join(dir, 'agents/state/supervisor.lock/pid'), 'utf8'));
        expect(ownerPid).toBe(alive[0].pid);
        for (const p of procs) if (p !== alive[0]) expect(exited.get(p.pid)).not.toBe(0);
        alive[0].kill('SIGTERM');
        expect(await alive[0].exited).toBe(0);
    } finally {
        const h = readJson<{ pid: number }>(join(dir, 'agents/state/controller-heartbeat.json'));
        for (const p of procs) {
            try { p.kill('SIGKILL'); } catch { /* already dead */ }
            await p.exited;
        }
        if (h && processAlive(h.pid)) process.kill(h.pid, 'SIGKILL');
        rmSync(dir, { recursive: true, force: true });
    }
}, 30_000);

test('stops an unregistered orphan browserPid when startup crashed before publishing browserEndpoint', async () => {
    const dir = makeSandbox();
    const fakeBrowser = Bun.spawn([process.execPath, '-e', 'setInterval(() => {}, 1000)'], {
        stdout: 'ignore',
        stderr: 'ignore',
    });
    writeFileSync(
        join(dir, 'agents/state/controller-heartbeat.json'),
        JSON.stringify({
            pid: 999999,
            supervisorPid: 999998,
            startedAt: Date.now() - 5000,
            at: Date.now() - 5000,
            phase: 'starting',
            run: 'isolated-test',
            bots: ['fixture'],
            browserPid: fakeBrowser.pid,
        }),
    );
    const supervisor = Bun.spawn([process.execPath, join(dir, 'agents/supervisor.ts')], {
        cwd: dir,
        stdout: 'ignore',
        stderr: 'ignore',
    });
    const health = () => readJson<{ pid: number }>(join(dir, 'agents/state/controller-heartbeat.json'));
    const wait = async (check: () => boolean) => {
        const end = Date.now() + 15_000;
        while (!check() && Date.now() < end) await Bun.sleep(50);
        expect(check()).toBe(true);
    };
    try {
        await wait(() => !!health() && health()!.pid !== 999999);
        await fakeBrowser.exited;
        expect(processAlive(fakeBrowser.pid)).toBe(false);
        const events = readFileSync(join(dir, 'agents/runs/supervisor.jsonl'), 'utf8');
        expect(events).toContain('orphan-browser-pid-stopped');
        supervisor.kill('SIGTERM');
        expect(await supervisor.exited).toBe(0);
    } finally {
        const h = health();
        try { fakeBrowser.kill('SIGKILL'); } catch { /* already dead */ }
        supervisor.kill('SIGKILL');
        await supervisor.exited;
        if (h && h.pid !== 999999 && processAlive(h.pid)) process.kill(h.pid, 'SIGKILL');
        rmSync(dir, { recursive: true, force: true });
    }
}, 30_000);
