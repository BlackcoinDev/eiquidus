const { execFileSync } = require('child_process');
const fs = require('fs');
const argument = (process.argv[2] != null && process.argv[2] != '' && (process.argv[2] == 'explorer-only' || process.argv[2] == 'dependencies-only') ? process.argv[2] : '');
const settings = require('../lib/settings');
let reloadWebserver = false;

function exit(code = 0) {
  const mongoose = require('mongoose');
  const finish = () => {
    if (code === 0)
      console.log('Explorer update complete');
    process.exit(code);
  };
  if (mongoose.connection && mongoose.connection.readyState !== 0)
    mongoose.disconnect().then(finish).catch(finish);
  else
    finish();
}

function getGitHead() {
  return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
}

function init_database(cb) {
  execFileSync(process.execPath, ['./scripts/compile_css.js'], { stdio: 'inherit' });

  const db = require('../lib/database');

  db.connect(null, function() {
    db.initialize_data_startup(function(initErr) {
      if (initErr) {
        console.error('Aborting explorer reload due to database initialization error:', initErr);
        exit(1);
        return;
      }

      return cb(null);
    });
  });
}

// check if the script should check for code updates
if (argument == '' || argument == 'explorer-only') {
  if (fs.existsSync('./.git')) {
    console.log(`${settings.localization.downloading_newest_explorer_code}.. ${settings.localization.please_wait}..\n`);

    try {
      const commit = getGitHead();
      console.log('Git response:');
      execFileSync('git', ['pull'], { stdio: 'inherit' });
      const newCommit = getGitHead();

      if (newCommit === commit) {
        console.log('\nExplorer code is already up-to-date');
      } else {
        console.log('\nExplorer code successfully updated');
        reloadWebserver = true;
      }
    } catch (err) {
      console.log('\nError updating explorer code. Maybe git is not installed globally or you made some custom changes to the explorer code?');
    }
  } else {
    console.log('WARNING: Explorer code not cloned from github and cannot be automatically updated!');
    console.log('Skipping explorer code update');
  }

  if (argument == 'explorer-only')
    console.log('');
}

// check if the script should check for outdated dependencies
if (argument == '' || argument == 'dependencies-only') {
  const { resolveNpmCommand } = require('./prestart');
  const runNpm = (args) => {
    const { cmd, cmdArgs, cmdOptions } = resolveNpmCommand(args);
    return execFileSync(cmd, cmdArgs, cmdOptions);
  };
  let outdatedPkgs = null;

  try {
    console.log(`${(argument == 'dependencies-only' ? '' : '\n')}${settings.localization.check_outdated_packages}.. ${settings.localization.please_wait}..`);
    runNpm(['outdated']);
    console.log('\nAll explorer packages are up-to-date');
  } catch (err) {
    outdatedPkgs = err && err.stdout ? err.stdout.toString().trim() : '';
  }

  console.log('');

  if (outdatedPkgs != null) {
    console.log(`${settings.localization.updating_explorer_packages}.. ${settings.localization.please_wait}..\n`);
    runNpm(['update']);

    try {
      runNpm(['outdated']);
      console.log('All explorer packages are up-to-date\n');
      reloadWebserver = true;
    } catch (err) {
      const stillOutdated = err && err.stdout ? err.stdout.toString().trim() : '';
      console.log(`The following packages are still out-of-date:\n${stillOutdated}\n`);

      // Reload when the outdated list actually CHANGED (fixed inverted equality check)
      if (stillOutdated !== outdatedPkgs)
        reloadWebserver = true;
    }
  }
}

// check if the web server should be reloaded
if (reloadWebserver == true) {
  console.log(`${settings.localization.checking_webserver_running}.. ${settings.localization.please_wait}..\n`);

  const path = require('path');
  const lib = require('../lib/explorer');
  let pidActive = false;

  const tmpFiles = fs.existsSync('./tmp') ? fs.readdirSync('./tmp') : [];
  const pm2Files = tmpFiles
    .filter((file) => file.startsWith('pm2') && file.endsWith('.pid'))
    .map((file) => path.basename(file, '.pid'));

  for (let i = 0; i < pm2Files.length; i++) {
    if (lib.is_locked([pm2Files[i]], true) == true) {
      pidActive = true;
      break;
    }
  }

  // Always compile CSS & initialize/migrate DB BEFORE restarting/reloading the server
  init_database(function() {
    if (pidActive == true) {
      console.log(`\n${settings.localization.reloading_explorer}.. ${settings.localization.please_wait}..\n`);
      execFileSync('pm2', ['reload', 'explorer'], { stdio: 'inherit' });
      console.log('');
      exit();
    } else if (fs.existsSync('./tmp/forever.pid') && lib.is_locked(['forever'], true) == true) {
      console.log(`\n${settings.localization.reloading_explorer}.. ${settings.localization.please_wait}..\n`);
      execFileSync('forever', ['restart', 'explorer'], { stdio: 'inherit' });
      console.log('');
      exit();
    } else {
      const request = require('postman-request');
      const restartHeaders = {};
      if (settings.webserver && settings.webserver.restart_token)
        restartHeaders['X-Restart-Token'] = settings.webserver.restart_token;

      request({ uri: `http://127.0.0.1:${settings.webserver.port}/system/restartexplorer`, headers: restartHeaders, timeout: 1000 }, function (error, response) {
        if (error != null) {
          console.log('Webserver is not running\n');
          exit();
        } else if (!response || response.statusCode !== 200) {
          const code = response ? response.statusCode : 'unknown';
          console.error(`Failed to restart explorer (HTTP ${code}). Ensure webserver.restart_token is configured in settings.json and the explorer is running in cluster mode.`);
          exit(1);
        } else {
          console.log(`\n${settings.localization.reloading_explorer}.. ${settings.localization.please_wait}..\n`);
          exit();
        }
      });
    }
  });
} else {
  exit();
}