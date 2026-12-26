const settings = require('../lib/settings');
const minNodeVersionMajor = '20';
const minNodeVersionMinor = '19';
const minNodeVersionRevision = '0';

// get the nodejs version
let nodeVersion = process.version;
let nodeVersionMajor = '0';
let nodeVersionMinor = '0';
let nodeVersionRevision = '0';

// check if the nodejs version # is blank or a very long string as that would usually indicate a problem
if (nodeVersion != null && nodeVersion != '' && nodeVersion.length < 16) {
  // remove the 'v' from the beginning of the version string
  if (nodeVersion.indexOf('v') == 0)
    nodeVersion = nodeVersion.slice(1);

  // split node version string into major, minor and revision
  const splitVersion = nodeVersion.split('.');

  nodeVersionMajor = splitVersion[0];

  if (splitVersion.length > 1)
    nodeVersionMinor = splitVersion[1];

  if (splitVersion.length > 2)
    nodeVersionRevision = splitVersion[2];
}

// check if the installed nodejs is an older version than supported by the explorer
if (!(nodeVersionMajor > minNodeVersionMajor || (nodeVersionMajor == minNodeVersionMajor && (nodeVersionMinor > minNodeVersionMinor || (nodeVersionMinor == minNodeVersionMinor && nodeVersionRevision >= minNodeVersionRevision))))) {
  console.log(`Please install an updated version of nodejs.\n\nInstalled: ${nodeVersion}\nRequired:  ${minNodeVersionMajor}.${minNodeVersionMinor}.${minNodeVersionRevision}`);
  process.exit(1);
}

function check_arguments_passed(cb) {
  const arguments = (process.argv[2] == null ? '' : process.argv[2]).split(' ');
  const pidName = (arguments != null && arguments.length > 0 && arguments[0] != null && arguments[0] != '' && (arguments[0] == 'pm2' || arguments[0] == 'forever') ? arguments[0] : 'node');
  const node_env = (arguments != null && arguments.length > 1 && arguments[1] != null && arguments[1] != '' ? arguments[1] : 'development');
  const reload = ((arguments != null && arguments.length > 2 && arguments[2] != null && arguments[2] != '' ? arguments[2] : '') == 'reload');

  // check 1st argument
  if (pidName != null) {
    const { exec } = require('child_process');

    // determine which argument was passed
    switch (pidName) {
      case 'pm2':
        // windows pm2 has problem loading locally, but other os's should work fine
        const isWinOS = process.platform == 'win32';
        
        // run a cmd to check if pm2 is installed
        exec(`npm list${(isWinOS ? ' -g' : '')} pm2`, (err, stdout, stderr) => {
          // split stdout string by new line
          var splitResponse = (stdout == null ? '' : stdout.trim()).split('\n').filter(element => element);

          // check if the cmd result contains an @ symbol
          if (splitResponse[1].indexOf('@') == -1) {
            console.log(`${settings.localization.installing_module.replace('{1}', 'pm2')}.. ${settings.localization.please_wait}..`);

            // install pm2
            exec(`npm install pm2@latest${(isWinOS ? ' -g' : '')}`, (err, stdout, stderr) => {
              // always return the pidName and node_env value for now without checking results
              return cb(pidName, node_env, reload);
            });
          } else
            return cb(pidName, node_env, reload);
        });
        break;
      case 'forever':
        // run a cmd to check if forever is installed
        exec('npm list forever', (err, stdout, stderr) => {
          // split stdout string by new line
          var splitResponse = (stdout == null ? '' : stdout.trim()).split('\n').filter(element => element);

          // check if the cmd result contains an @ symbol
          if (splitResponse[1].indexOf('@') == -1) {
            console.log(`${settings.localization.installing_module.replace('{1}', 'forever')}.. ${settings.localization.please_wait}..`);
            
            // install forever
            exec('npm install forever', (err, stdout, stderr) => {
              // always return the pidName and node_env value for now without checking results
              return cb(pidName, node_env, reload);
            });
          } else
            return cb(pidName, node_env, reload);
        });
        break;
      default:
        // argument not passed or unknown argument
        return cb(pidName, node_env, reload);
    }
  } else
    return cb(pidName, node_env, reload);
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