/** A stand-in for the installed CLI. It answers `profile validate` and plays one TUI behavior, set by behavior.txt. */
import {spawn} from 'node:child_process';
import {readFileSync, writeFileSync} from 'node:fs';
const behavior = readFileSync(new URL('behavior.txt', import.meta.url), 'utf8').trim(), [command] = process.argv.slice(2);
if (command === 'tui') {
  // The test reads this file to learn which processes must be gone afterwards.
  const note = pids => writeFileSync(new URL('pids.json', import.meta.url), JSON.stringify(pids));
  note([process.pid]);
  if (behavior === 'stuck') {
    for (const signal of ['SIGHUP', 'SIGTERM', 'SIGINT']) process.on(signal, () => {});
    setInterval(() => {}, 1000);
  } else {
    const ask = signal => fetch(process.env.MILLFORGE_RUNTIME_TRIAL + '/v1/chat/completions', {method: 'POST', body: '{"model":"fixture-model"}', signal});
    process.stdin.setRawMode(true);
    console.log('in-memory session');
    let turns = 0, stop;
    process.stdin.on('data', async data => {
      const text = String(data);
      if (text === '\x1b') stop.abort();
      else if (text.startsWith('/quit')) {
        process.stdin.setRawMode(false);
        if (behavior === 'leaver') {
          const left = spawn(process.execPath, ['-e', "process.on('SIGHUP',()=>{});setInterval(()=>{},1000)"], {stdio: 'ignore'});
          note([process.pid, left.pid]);
          await new Promise(resolve => setTimeout(resolve, 300));
        }
        process.exit(0);
      } else {
        stop = new AbortController();
        const reply = await ask(stop.signal);
        console.log(++turns === 1 ? 'FIRST_REPLY' : 'HELD_REPLY');
        await reply.text().catch(() => {});
      }
    });
  }
} else if (command === 'profile') console.log(JSON.stringify({digest: '0'.repeat(64)}));
else process.exitCode = 1;
