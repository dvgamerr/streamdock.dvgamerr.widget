const path = require('path');
const fs = require('fs-extra');
const { execFile, spawn } = require('child_process');
const { promisify } = require('util');

const manifest = {};
const { PUUID, Actions, i18n, CategoryIcon, Version, Software, ApplicationsToMonitor } = require('../src/manifest.cjs');
const RETRYABLE_PATH_ERRORS = new Set(['EBUSY', 'ENOTEMPTY', 'EPERM', 'EMFILE', 'ENFILE']);
const DEFAULT_PATH_MAX_ATTEMPTS = 8;
const execFileAsync = promisify(execFile);
const PluginName = `${PUUID}.sdPlugin`;
const PackagedPluginPath = path.join('artifacts', PluginName);
const StreamDockDataRoot = process.env.APPDATA && path.join(process.env.APPDATA, 'HotSpot/StreamDock');
const StreamDockLogRoot = StreamDockDataRoot && path.join(StreamDockDataRoot, 'logs');
const PluginRoot = process.env.STREAMDOCK_PLUGIN_ROOT || (StreamDockDataRoot && path.join(StreamDockDataRoot, 'plugins'));
const PluginPath = PluginRoot ? path.join(PluginRoot, PluginName) : null;
console.log('Starting automated build...');

// Development environment setup
if (process.argv[2] === 'dev') {
  fs.removeSync('./dist') || fs.mkdirSync('./dist') || fs.copySync('./public', './dist');
  fs.copyFileSync('./script/_.html', './dist/_.html');
}

// Generate based on user configuration
manifest.Actions = Actions.map((item) => {
  item.Name = item.i18n['en'].Name;
  item.Tooltip = item.i18n['en'].Tooltip;
  item.UUID = `${PUUID}.` + item.UUID;
  item.PropertyInspectorPath = process.argv[2] === 'dev' ? '_.html' : 'index.html';
  return item;
});
manifest.Version = Version;
manifest.Name = i18n['en'].Name;
manifest.Icon = CategoryIcon;
manifest.CategoryIcon = CategoryIcon;
manifest.Category = i18n['en'].Name;
manifest.Description = i18n['en'].Description;
manifest.CodePath = process.argv[2] === 'dev' ? '_.html' : 'index.html';

// Fixed version generation
manifest.SDKVersion = 2;
manifest.Author = 'MiraBox';
manifest.URL = 'http://video.hotspotek.com.cn/';
manifest.OS = [
  {
    Platform: 'mac',
    MinimumVersion: '10.11'
  },
  {
    Platform: 'windows',
    MinimumVersion: '7'
  }
];

// Language file generation
Object.keys(i18n).forEach((item) => {
  const obj = {};
  obj.Name = i18n[item].Name;
  obj.Category = i18n[item].Name;
  obj.Description = i18n[item].Description;
  manifest.Actions.forEach((action) => {
    obj[action.UUID] = {
      Name: action.i18n[item].Name,
      Tooltip: action.i18n[item].Tooltip
    };
  });
  obj.Localization = {};
  fs.writeJSONSync(`./dist/${item}.json`, obj);
});

// Generate manifest file
manifest.Actions = manifest.Actions.map((item) => {
  delete item.i18n;
  return item;
});
manifest.Software = Software;
manifest.ApplicationsToMonitor = ApplicationsToMonitor;
fs.writeJSONSync('./dist/manifest.json', manifest, { spaces: 2, EOL: '\r\n' });

// Auto-generate one launcher per PowerShell script in dist/scripts/.
// We emit a .vbs wrapper (instead of .bat) so the cmd console window does
// NOT flash on key press. The .vbs uses WScript.Shell.Run with windowStyle=0
// to launch powershell.exe completely hidden.
const scriptsDir = './dist/scripts';
if (fs.existsSync(scriptsDir)) {
  const psFiles = fs.readdirSync(scriptsDir).filter((f) => f.toLowerCase().endsWith('.ps1'));
  psFiles.forEach((file) => {
    const base = path.basename(file, path.extname(file));
    const vbsPath = path.join(scriptsDir, `${base}.vbs`);
    const vbsBody =
      `' Auto-generated hidden launcher for ${base}.ps1 — do not edit by hand.\r\n` +
      `Set sh  = CreateObject("WScript.Shell")\r\n` +
      `Set fso = CreateObject("Scripting.FileSystemObject")\r\n` +
      `dir = fso.GetParentFolderName(WScript.ScriptFullName)\r\n` +
      `cmd = "pwsh.exe -ExecutionPolicy Bypass -NoProfile -WindowStyle Hidden -File """ & dir & "\\${base}.ps1"""\r\n` +
      `sh.Run cmd, 0, False\r\n`;
    fs.writeFileSync(vbsPath, vbsBody, { encoding: 'utf8' });
  });
  console.log(`Generated ${psFiles.length} hidden PowerShell launcher(s).`);
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function withPathRetries(action, targetPath, operation, maxAttempts = DEFAULT_PATH_MAX_ATTEMPTS) {
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await operation();
      return;
    } catch (error) {
      const canRetry = RETRYABLE_PATH_ERRORS.has(error.code);
      if (!canRetry || attempt === maxAttempts) {
        throw error;
      }

      const delay = attempt * 500;
      console.warn(`Path is busy. Retrying ${action} in ${delay}ms (${attempt}/${maxAttempts}): ${targetPath}`);
      await wait(delay);
    }
  }
}

async function removePathWithRetries(targetPath, maxAttempts = DEFAULT_PATH_MAX_ATTEMPTS) {
  await withPathRetries('remove', targetPath, () => fs.remove(targetPath), maxAttempts);
}

async function copyPathWithRetries(sourcePath, targetPath, maxAttempts = DEFAULT_PATH_MAX_ATTEMPTS) {
  await withPathRetries('copy', targetPath, () => fs.copy(sourcePath, targetPath, { overwrite: true }), maxAttempts);
}

async function stagePackagedPlugin() {
  await removePathWithRetries(PackagedPluginPath);
  await fs.ensureDir(path.dirname(PackagedPluginPath));
  await fs.copy('./dist', PackagedPluginPath, { overwrite: true });
  console.log(`Packaged plugin to ${path.resolve(PackagedPluginPath)}.`);
}

async function resolveStreamDockExecutablePath() {
  if (process.env.STREAMDOCK_EXE && (await fs.pathExists(process.env.STREAMDOCK_EXE))) {
    return process.env.STREAMDOCK_EXE;
  }

  if (StreamDockLogRoot && (await fs.pathExists(StreamDockLogRoot))) {
    const logFiles = await Promise.all(
      (await fs.readdir(StreamDockLogRoot))
        .filter((name) => /^log-.*\.txt$/i.test(name))
        .map(async (name) => {
          const fullPath = path.join(StreamDockLogRoot, name);
          const stats = await fs.stat(fullPath);
          return { fullPath, mtimeMs: stats.mtimeMs };
        })
    );

    logFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);

    for (const file of logFiles.slice(0, 5)) {
      const matches = [...(await fs.readFile(file.fullPath, 'utf8')).matchAll(/"([A-Za-z]:\\[^"\r\n]+\.exe)"/g)];

      for (const match of matches.reverse()) {
        const executablePath = match[1];
        if (await fs.pathExists(executablePath)) {
          return executablePath;
        }
      }
    }
  }

  return null;
}

function quotePowerShell(value) {
  return `'${value.replace(/'/g, "''")}'`;
}

async function restartStreamDockForPublish(targetPath) {
  const executablePath = await resolveStreamDockExecutablePath();
  if (!executablePath) {
    throw new Error(
      'StreamDock locked the plugin directory and the executable path could not be resolved. ' +
        'Set STREAMDOCK_EXE to the StreamDock .exe path so bun plugins can restart it automatically.'
    );
  }

  const processName = path.basename(executablePath, path.extname(executablePath));
  console.warn(`StreamDock locked the plugin directory. Restarting ${processName} to finish publish...`);

  await execFileAsync('powershell.exe', ['-NoProfile', '-Command', `Get-Process -Name ${quotePowerShell(processName)} -ErrorAction SilentlyContinue | Stop-Process -Force`]);

  await wait(1500);

  try {
    await publishPlugin(targetPath);
  } finally {
    spawn(executablePath, [], {
      detached: true,
      stdio: 'ignore'
    }).unref();
  }
}

async function readDirEntries(dirPath) {
  return new Map((await fs.readdir(dirPath, { withFileTypes: true })).map((entry) => [entry.name, entry]));
}

async function syncDirectory(sourcePath, targetPath) {
  await fs.ensureDir(targetPath);
  const sourceEntries = await readDirEntries(sourcePath);
  const targetEntries = await readDirEntries(targetPath);

  for (const [name, sourceEntry] of sourceEntries) {
    const sourceEntryPath = path.join(sourcePath, name);
    const targetEntryPath = path.join(targetPath, name);
    const targetEntry = targetEntries.get(name);

    if (sourceEntry.isDirectory()) {
      if (targetEntry && !targetEntry.isDirectory()) {
        await removePathWithRetries(targetEntryPath);
      }

      await syncDirectory(sourceEntryPath, targetEntryPath);
      continue;
    }

    if (targetEntry && targetEntry.isDirectory()) {
      await removePathWithRetries(targetEntryPath);
    }

    await copyPathWithRetries(sourceEntryPath, targetEntryPath);
  }

  for (const [name] of targetEntries) {
    if (!sourceEntries.has(name)) {
      await removePathWithRetries(path.join(targetPath, name));
    }
  }
}

async function publishPlugin(targetPath) {
  await fs.ensureDir(path.dirname(targetPath));
  await syncDirectory(PackagedPluginPath, targetPath);
  console.log(`Published plugin to ${targetPath}.`);
}

(async () => {
  await stagePackagedPlugin();

  if (!PluginPath) {
    console.warn(
      'Skipping live publish because no StreamDock plugin root was found. ' +
        `Set STREAMDOCK_PLUGIN_ROOT to install automatically. Packaged plugin: ${path.resolve(PackagedPluginPath)}`
    );
    return;
  }

  try {
    await publishPlugin(PluginPath);
  } catch (error) {
    if (!RETRYABLE_PATH_ERRORS.has(error.code) || process.platform !== 'win32') {
      throw error;
    }

    await restartStreamDockForPublish(PluginPath);
  }
})().catch((error) => {
  console.error(`Failed to publish plugin to ${PluginPath}.`, error);
  process.exitCode = 1;
});
