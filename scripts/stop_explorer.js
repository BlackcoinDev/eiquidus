const settings = require('../lib/settings');
const { execFile } = require('child_process');

function validate_port(port) {
  return (port != null && typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535);
}

function parseListenerPids(stdout, platform) {
  if (!stdout || typeof stdout !== 'string')
    return [];
  const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const pids = new Set();

  for (const line of lines) {
    if (platform === 'win32') {
      const cols = line.split(/\s+/);
      const maybePid = cols[cols.length - 1];
      if (/^\d+$/.test(maybePid) && Number(maybePid) > 0)
        pids.add(Number(maybePid));
    } else if (/^\d+$/.test(line) && Number(line) > 0) {
      pids.add(Number(line));
    }
  }
  return Array.from(pids);
}

function findListeningPids(port, cb) {
  if (process.platform === 'win32') {
    execFile('netstat', ['-ano', '-p', 'tcp'], (err, stdout) => {
      if (err || !stdout)
        return cb([]);
      const matching = stdout
        .split(/\r?\n/)
        .filter((line) => line.includes(`:${port} `) && line.includes('LISTENING'))
        .join('\n');
      return cb(parseListenerPids(matching, 'win32'));
    });
    return;
  }

  execFile('lsof', ['-t', '-sTCP:LISTEN', `-i:${port}`], (err, stdout) => {
    if (err || !stdout)
      return cb([]);
    return cb(parseListenerPids(stdout, process.platform));
  });
}

if (require.main === module) {
  if (validate_port(settings.webserver.port)) {
    findListeningPids(settings.webserver.port, function(pids) {
      if (pids.length === 0) {
        console.log('Error: Cannot stop explorer because it is not currently running');
        process.exit(1);
      }

      let signaled = 0;
      for (const pid of pids) {
        try {
          process.kill(pid, 'SIGINT');
          signaled++;
        } catch (err) {
          if (!err || err.code !== 'ESRCH')
            console.warn(`Failed to signal PID ${pid}:`, err && err.message ? err.message : err);
        }
      }

      if (signaled === 0) {
        console.log('Error: Cannot stop explorer because no listening process could be signaled');
        process.exit(1);
      }

      console.log(`${settings.localization.explorer_shutting_down}.. ${settings.localization.please_wait}..`);
      process.exit(0);
    });
  } else {
    console.log('Error: webserver.port value not found in settings.json.');
    process.exit(1);
  }
}

module.exports = {
  validate_port,
  parseListenerPids
};