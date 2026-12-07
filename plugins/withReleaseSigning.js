const { withAppBuildGradle, createRunOncePlugin } = require('@expo/config-plugins');
const fs = require('fs');
const path = require('path');

const PLUGIN_NAME = 'withReleaseSigning';
const REQUIRED_KEYS = ['storeFile', 'storePassword', 'keyAlias', 'keyPassword'];

function parseProperties(content) {
  const result = {};
  const lines = String(content || '').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    const eqIdx = line.indexOf('=');
    const colonIdx = line.indexOf(':');
    let sepIdx = -1;
    if (eqIdx >= 0 && colonIdx >= 0) {
      sepIdx = Math.min(eqIdx, colonIdx);
    } else {
      sepIdx = Math.max(eqIdx, colonIdx);
    }
    if (sepIdx <= 0) continue;
    const key = line.slice(0, sepIdx).trim();
    const val = line.slice(sepIdx + 1).trim();
    result[key] = val;
  }
  return result;
}

function validateReleaseSigningProperties(propsPath) {
  const trimmed = typeof propsPath === 'string' ? propsPath.trim() : '';
  if (!trimmed) return null;

  const resolvedPropsPath = path.resolve(trimmed);
  if (!fs.existsSync(resolvedPropsPath)) {
    throw new Error(
      `[withReleaseSigning] WHISPERCHAT_KEYSTORE_PROPERTIES points to missing file: ${resolvedPropsPath}`
    );
  }

  const stat = fs.statSync(resolvedPropsPath);
  if (!stat.isFile()) {
    throw new Error(
      `[withReleaseSigning] WHISPERCHAT_KEYSTORE_PROPERTIES is not a file: ${resolvedPropsPath}`
    );
  }

  const props = parseProperties(fs.readFileSync(resolvedPropsPath, 'utf8'));
  for (const key of REQUIRED_KEYS) {
    if (!props[key] || !props[key].trim()) {
      throw new Error(
        `[withReleaseSigning] Missing required property "${key}" in ${resolvedPropsPath}`
      );
    }
  }

  const rawStoreFile = props.storeFile.trim();
  const resolvedStoreFile = path.isAbsolute(rawStoreFile)
    ? rawStoreFile
    : path.resolve(path.dirname(resolvedPropsPath), rawStoreFile);

  if (!fs.existsSync(resolvedStoreFile)) {
    throw new Error(
      `[withReleaseSigning] Keystore storeFile does not exist: ${resolvedStoreFile}`
    );
  }

  return {
    propsPath: resolvedPropsPath,
    storeFile: resolvedStoreFile,
    keyAlias: props.keyAlias.trim(),
  };
}

const RELEASE_SIGNING_CONFIG_SNIPPET = `        release {
            def ksPropsPath = System.getenv('WHISPERCHAT_KEYSTORE_PROPERTIES')?.trim() ?: (findProperty('WHISPERCHAT_KEYSTORE_PROPERTIES')?.toString()?.trim())
            if (ksPropsPath) {
                def ksPropsFile = file(ksPropsPath)
                if (!ksPropsFile.exists()) {
                    throw new GradleException("[withReleaseSigning] WHISPERCHAT_KEYSTORE_PROPERTIES file not found: \${ksPropsPath}")
                }
                def ksProps = new Properties()
                ksPropsFile.withInputStream { ksProps.load(it) }
                ['storeFile', 'storePassword', 'keyAlias', 'keyPassword'].each { key ->
                    if (!ksProps.getProperty(key)?.trim()) {
                        throw new GradleException("[withReleaseSigning] Missing required property '\${key}' in \${ksPropsPath}")
                    }
                }
                def rawStoreFile = ksProps.getProperty('storeFile').trim()
                def resolvedStoreFile = new File(rawStoreFile).isAbsolute() ? file(rawStoreFile) : new File(ksPropsFile.parentFile, rawStoreFile)
                if (!resolvedStoreFile.exists()) {
                    throw new GradleException("[withReleaseSigning] Keystore file not found: \${resolvedStoreFile}")
                }
                storeFile resolvedStoreFile
                storePassword ksProps.getProperty('storePassword').trim()
                keyAlias ksProps.getProperty('keyAlias').trim()
                keyPassword ksProps.getProperty('keyPassword').trim()
            }
        }`;

function applyReleaseSigningGradle(contents) {
  let updated = contents;

  if (!updated.includes('[withReleaseSigning]')) {
    updated = updated.replace(
      /(signingConfigs\s*\{\s*\n\s*debug\s*\{[\s\S]*?\n\s*\})/,
      `$1\n${RELEASE_SIGNING_CONFIG_SNIPPET}`
    );
  }

  updated = updated.replace(
    /(buildTypes\s*\{[\s\S]*?release\s*\{[\s\S]*?)signingConfig\s+signingConfigs\.debug/,
    `$1def releaseKsPropsPath = System.getenv('WHISPERCHAT_KEYSTORE_PROPERTIES')?.trim() ?: (findProperty('WHISPERCHAT_KEYSTORE_PROPERTIES')?.toString()?.trim())\n            signingConfig releaseKsPropsPath ? signingConfigs.release : signingConfigs.debug`
  );

  return updated;
}

const withReleaseSigning = (config) => {
  validateReleaseSigningProperties(process.env.WHISPERCHAT_KEYSTORE_PROPERTIES);

  return withAppBuildGradle(config, (modConfig) => {
    validateReleaseSigningProperties(process.env.WHISPERCHAT_KEYSTORE_PROPERTIES);
    modConfig.modResults.contents = applyReleaseSigningGradle(modConfig.modResults.contents);
    return modConfig;
  });
};

const plugin = createRunOncePlugin(withReleaseSigning, PLUGIN_NAME, '1.0.0');
plugin.validateReleaseSigningProperties = validateReleaseSigningProperties;
plugin.applyReleaseSigningGradle = applyReleaseSigningGradle;
module.exports = plugin;
