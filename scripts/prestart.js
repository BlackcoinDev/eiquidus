const settings = require('../lib/settings');
const minNodeVersionMajor = 20;
const minNodeVersionMinor = 19;
const minNodeVersionRevision = 0;

function parseNodeVersion(versionStr) {
  let nodeVersionMajor = 0;
  let nodeVersionMinor = 0;
  let nodeVersionRevision = 0;
  if (versionStr != null && versionStr !== '' && versionStr.length < 16) {
    let cleaned = String(versionStr);
    if (cleaned.indexOf('v') === 0)
      cleaned = cleaned.slice(1);
    const splitVersion = cleaned.split('.');
    nodeVersionMajor = parseInt(splitVersion[0], 10) || 0;
    if (splitVersion.length > 1)
      nodeVersionMinor = parseInt(splitVersion[1], 10) || 0;
    if (splitVersion.length > 2)
      nodeVersionRevision = parseInt(splitVersion[2], 10) || 0;
  }
  return { major: nodeVersionMajor, minor: nodeVersionMinor, revision: nodeVersionRevision };
}

function isNodeVersionSupported(versionStr) {
  const { major, minor, revision } = parseNodeVersion(versionStr);
  return (
    major > minNodeVersionMajor ||
    (major === minNodeVersionMajor && (
      minor > minNodeVersionMinor ||
      (minor === minNodeVersionMinor && revision >= minNodeVersionRevision)
    ))
  );
}

// parse node version numerically
const nodeVersion = process.version;
const versionSupported = isNodeVersionSupported(nodeVersion);

if (require.main === module && !versionSupported) {
  console.log(`Please install an updated version of nodejs.\n\nInstalled: ${nodeVersion}\nRequired:  ${minNodeVersionMajor}.${minNodeVersionMinor}.${minNodeVersionRevision}`);
  process.exit(1);
}

function check_arguments_passed(cb) {
  const argsList = (process.argv[2] == null ? '' : process.argv[2]).split(' ');
  const pidName = (argsList.length > 0 && (argsList[0] == 'pm2' || argsList[0] == 'forever') ? argsList[0] : 'node');
  const node_env = (argsList.length > 1 && argsList[1] ? argsList[1] : 'development');
  const reload = (argsList.length > 2 && argsList[2] == 'reload');

  const { execFile } = require('child_process');

  function ensurePkgInstalled(pkgName, installSpec, isGlobal, done) {
    const listArgs = isGlobal ? ['list', '-g', pkgName] : ['list', pkgName];
    const listCall = resolveNpmCommand(listArgs);
    execFile(listCall.cmd, listCall.cmdArgs, listCall.cmdOptions, (err, stdout) => {
      const splitResponse = (stdout == null ? '' : stdout.trim()).split(/\r?\n/).filter(Boolean);
      const hasInstalled = splitResponse.length > 1 && splitResponse[1].indexOf('@') !== -1;

      if (!hasInstalled) {
        console.log(`${settings.localization.installing_module.replace('{1}', pkgName)}.. ${settings.localization.please_wait}..`);
        const installArgs = isGlobal ? ['install', '-g', installSpec] : ['install', installSpec];
        const installCall = resolveNpmCommand(installArgs);
        execFile(installCall.cmd, installCall.cmdArgs, installCall.cmdOptions, () => done());
      } else {
        done();
      }
    });
  }

  switch (pidName) {
    case 'pm2':
      ensurePkgInstalled('pm2', 'pm2@latest', process.platform === 'win32', () => cb(pidName, node_env, reload));
      break;
    case 'forever':
      ensurePkgInstalled('forever', 'forever', false, () => cb(pidName, node_env, reload));
      break;
    default:
      return cb(pidName, node_env, reload);
  }
}

function quoteWindowsCmdArg(arg) {
  const str = String(arg);
  if (/[\r\n\0]/.test(str))
    throw new Error('Invalid control character in command argument');
  // Escape cmd.exe double-quote/percent metacharacters for /d /s /c invocation
  const escaped = str
    .replace(/"/g, '""')
    .replace(/%/g, '"^%"');
  return `"${escaped}"`;
}

function resolveNpmCommand(args, options = {}, platform = process.platform) {
  if (platform === 'win32') {
    const cmdLine = ['npm.cmd', ...args].map(quoteWindowsCmdArg).join(' ');
    return {
      cmd: process.env.ComSpec || 'cmd.exe',
      cmdArgs: ['/d', '/s', '/c', `"${cmdLine}"`],
      cmdOptions: Object.assign({}, options, { shell: false, windowsVerbatimArguments: true })
    };
  }
  return { cmd: 'npm', cmdArgs: args, cmdOptions: options };
}

function resolveNodeCliCommand(pkgBinPath, fallbackBin, args, options) {
  try {
    const resolvedScript = require.resolve(pkgBinPath);
    return { cmd: process.execPath, cmdArgs: [resolvedScript, ...args], cmdOptions: options };
  } catch (resolveErr) {
    if (process.platform === 'win32') {
      const path = require('path');
      const fs = require('fs');
      const appData = process.env.APPDATA || '';
      const globalScript = path.join(appData, 'npm', 'node_modules', pkgBinPath);
      if (appData && fs.existsSync(globalScript))
        return { cmd: process.execPath, cmdArgs: [globalScript, ...args], cmdOptions: options };
      // Avoid shell: true string concatenation; invoke cmd.exe with explicit quoting
      const cmdLine = [fallbackBin + '.cmd', ...args].map(quoteWindowsCmdArg).join(' ');
      return {
        cmd: process.env.ComSpec || 'cmd.exe',
        cmdArgs: ['/d', '/s', '/c', `"${cmdLine}"`],
        cmdOptions: Object.assign({}, options, { shell: false, windowsVerbatimArguments: true })
      };
    }
    return { cmd: fallbackBin, cmdArgs: args, cmdOptions: options };
  }
}

function runNodeCliSync(pkgBinPath, fallbackBin, args, options) {
  const { execFileSync } = require('child_process');
  const { cmd, cmdArgs, cmdOptions } = resolveNodeCliCommand(pkgBinPath, fallbackBin, args, options);
  // Execute outside resolution try/catch so child-process errors propagate instead of re-running via fallback
  return execFileSync(cmd, cmdArgs, cmdOptions);
}

if (require.main === module) {
  // check if arguments were passed into this script
  check_arguments_passed(function(pidName, node_env, reload) {
    const { execFileSync } = require('child_process');
    const safeNodeEnv = (node_env === 'production' || node_env === 'development' || node_env === 'test') ? node_env : 'development';
    const childEnv = Object.assign({}, process.env, { NODE_ENV: safeNodeEnv });

    // compile scss to css
    execFileSync(process.execPath, ['./scripts/compile_css.js'], { stdio: 'inherit', env: childEnv });

    const db = require('../lib/database');

    // connect to the mongo database
    db.connect(null, function() {
      // initialize the database
      db.initialize_data_startup(function(initErr) {
        if (initErr) {
          console.error('Aborting startup due to database initialization error:', initErr);
          process.exit(1);
        }

        // check if the webserver should be started from here based on the pidName
        switch (pidName) {
          case 'pm2':
            let startOrReloadPm2 = (reload ? 'reload' : 'start');

            // get a json list of pm2 processes
            let result = null;
            try {
              result = runNodeCliSync('pm2/bin/pm2', 'pm2', ['jlist'], { env: childEnv });
            } catch (e) {
              result = null;
            }

            // check if the result is null
            if (result != null) {
              try {
                // convert return result to JSON
                result = JSON.parse(result.toString());

                // loop through the results
                for (let i = 0; i < result.length; i++) {
                  // check if this is an explorer process
                  if (result[i].name == 'explorer') {
                    // explorer process exists, so reload the process
                    startOrReloadPm2 = 'reload';
                    break;
                  }
                }
              } catch(e) {
                // do nothing
              }
            }

            runNodeCliSync('pm2/bin/pm2', 'pm2', [startOrReloadPm2, './bin/instance', '-i', '0', '-n', 'explorer', '-p', './tmp/pm2.pid', '--node-args=--stack-size=10000', '--update-env'], { stdio: 'inherit', env: childEnv });
            break;
          case 'forever':
            const path = require('path');
            const startOrReloadForever = (reload ? 'restart' : 'start');

            runNodeCliSync('forever/bin/forever', 'forever', [startOrReloadForever, '--append', '--uid', 'explorer', '--pidFile', path.resolve('./tmp/forever.pid'), './bin/cluster'], { stdio: 'inherit', env: childEnv });
            break;
        }

        // finished pre-loading
        process.exit(0);
      });
    });
  });
}

module.exports = {
  parseNodeVersion,
  isNodeVersionSupported,
  quoteWindowsCmdArg,
  resolveNpmCommand
};