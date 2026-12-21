#!/usr/bin/env node
// A fake VS Code CLI for end-to-end tests:  node fake-code.mjs --state <state.json> <code args...>
//   --version                 prints a version
//   agent ps --json           lists the fake standalone host while its PID is alive
//   agent host --port P --connection-token-file F ...
//                             runs a fake AHP server on P, starts a fake copilot-runtime child that
//                             holds the session lock, prints a banner containing the token, and
//                             records its environment and received turns in the state folder;
//                             while the state has work: true, a busy child runs under it;
//                             state.chat overrides the chat snapshot (backgroundWork, say).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { startFakeAhp } from './fake-ahp-server.mjs';
import { continueTurnLines } from './helpers.mjs';

const argv = process.argv.slice(2);
const si = argv.indexOf('--state');
const stateFile = argv[si + 1];
const args = argv.slice(si + 2);
const read = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const write = (s) => fs.writeFileSync(stateFile, JSON.stringify(s, null, 2));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

if (args[0] === '--version') {
  console.log('9.9.9-fake\n0000000\nx64');
} else if (args[0] === 'agent' && args[1] === 'ps') {
  const s = read();
  // state.writeOnPs { file, text }: write a file while the watcher runs (a trim request, say), once.
  if (s.writeOnPs) {
    fs.writeFileSync(s.writeOnPs.file, s.writeOnPs.text);
    write({ ...s, writeOnPs: null });
  }
  const hosts = s.hostPid && alive(s.hostPid)
    ? [{ host: { type: 'standalone', pid: s.hostPid, address: `localhost:${s.port}` }, sessions: s.activeSessions ?? [] }]
    : [];
  console.log(JSON.stringify(hosts));
} else if (args[0] === 'agent' && args[1] === 'host') {
  const opt = (n) => args[args.indexOf(n) + 1];
  const port = Number(opt('--port'));
  const token = fs.readFileSync(opt('--connection-token-file'), 'utf8').trim();
  const s = read();
  const dir = path.dirname(stateFile);
  const server = await startFakeAhp({
    port, token, sessionUri: s.ahpSession, workingDirectories: [s.repoUri], behavior: s.ahpBehavior, chat: s.chat,
    onTurn: (a) => {
      fs.appendFileSync(path.join(dir, 'received.jsonl'), JSON.stringify(a) + '\n');
      // state.turnEvents ('auth' | 'working' | ...): what the accepted turn writes to the session log.
      const kind = read().turnEvents;
      if (kind && read().ahpBehavior !== 'reject') fs.appendFileSync(path.join(s.sessionDir, 'events.jsonl'), continueTurnLines(kind, Date.now(), 110));
    },
  });
  // The fake copilot-runtime: a child that holds the session lock until the host tree is killed.
  const rt = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(s.sessionDir, `inuse.${rt.pid}.lock`), '');
  fs.writeFileSync(path.join(dir, `host-env-${process.pid}.json`), JSON.stringify(Object.keys(process.env)));
  write({ ...read(), hostPid: process.pid, runtimePid: rt.pid, starts: (s.starts ?? 0) + 1 });
  console.log(`Agent host listening on http://localhost:${server.port}/?tkn=${token}`);
  // state.work: a busy child under the host (a test run, say), started and stopped on request.
  let work = null;
  setInterval(() => {
    try {
      const want = read().work;
      if (want && !work) {
        work = spawn(process.execPath, ['-e', 'for (;;) {}'], { stdio: 'ignore' });
        write({ ...read(), workPid: work.pid });
      } else if (!want && work) {
        work.kill();
        work = null;
        write({ ...read(), workPid: null });
      }
    } catch { /* the test is writing the state file; next tick */ }
  }, 200);
  process.on('SIGTERM', () => { rt.kill(); work?.kill(); process.exit(0); });
} else {
  console.error(`fake-code: unsupported ${args.join(' ')}`);
  process.exit(2);
}
