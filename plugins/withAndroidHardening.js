const {
  withAndroidManifest,
  withAppBuildGradle,
  withDangerousMod,
  withGradleProperties,
  createRunOncePlugin,
  AndroidConfig,
} = require('@expo/config-plugins');
const fs = require('fs');
const path = require('path');

const PLUGIN_NAME = 'withAndroidHardening';

function isQaCaptureEnabled(env = process.env) {
  return Boolean(env && env.EXPO_PUBLIC_QA_CAPTURE === '1');
}

const DATA_EXTRACTION_RULES_XML = `<?xml version="1.0" encoding="utf-8"?>
<!-- Android 12+ (API 31+): Loại trừ toàn bộ dữ liệu ứng dụng khỏi cloud backup và device transfer -->
<data-extraction-rules>
    <cloud-backup>
        <exclude domain="root" path="." />
        <exclude domain="file" path="." />
        <exclude domain="database" path="." />
        <exclude domain="sharedpref" path="." />
        <exclude domain="external" path="." />
    </cloud-backup>
    <device-transfer>
        <exclude domain="root" path="." />
        <exclude domain="file" path="." />
        <exclude domain="database" path="." />
        <exclude domain="sharedpref" path="." />
        <exclude domain="external" path="." />
    </device-transfer>
</data-extraction-rules>
`;

const FULL_BACKUP_CONTENT_XML = `<?xml version="1.0" encoding="utf-8"?>
<!-- Android <= 11 (API <= 30): Loại trừ toàn bộ dữ liệu ứng dụng khỏi Auto Backup / adb backup -->
<full-backup-content>
    <exclude domain="root" path="." />
    <exclude domain="file" path="." />
    <exclude domain="database" path="." />
    <exclude domain="sharedpref" path="." />
    <exclude domain="external" path="." />
</full-backup-content>
`;

/**
 * Determine whether an activity declares the MAIN/LAUNCHER intent-filter.
 * Only the launcher entry point needs android:exported="true".
 */
function isLauncherActivity(activity) {
  const filters = Array.isArray(activity?.['intent-filter']) ? activity['intent-filter'] : [];
  return filters.some((filter) => {
    const actions = Array.isArray(filter.action) ? filter.action : [];
    const categories = Array.isArray(filter.category) ? filter.category : [];
    const hasMain = actions.some((a) => a?.$?.['android:name'] === 'android.intent.action.MAIN');
    const hasLauncher = categories.some(
      (c) => c?.$?.['android:name'] === 'android.intent.category.LAUNCHER'
    );
    return hasMain && hasLauncher;
  });
}

function mergeToolsReplace(existingValue, additions) {
  const parts = new Set(
    String(existingValue || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  );
  additions.forEach((attr) => {
    parts.add(attr);
  });
  return Array.from(parts).join(',');
}

const withBackupExclusionXml = (config) =>
  withDangerousMod(config, [
    'android',
    async (modConfig) => {
      const xmlDir = path.join(
        modConfig.modRequest.platformProjectRoot,
        'app',
        'src',
        'main',
        'res',
        'xml'
      );
      fs.mkdirSync(xmlDir, { recursive: true });
      fs.writeFileSync(
        path.join(xmlDir, 'data_extraction_rules.xml'),
        DATA_EXTRACTION_RULES_XML,
        'utf8'
      );
      fs.writeFileSync(
        path.join(xmlDir, 'backup_rules.xml'),
        FULL_BACKUP_CONTENT_XML,
        'utf8'
      );
      return modConfig;
    },
  ]);

const withHardenedManifest = (config) =>
  withAndroidManifest(config, (modConfig) => {
    const { manifest } = modConfig.modResults;
    if (!manifest.$) manifest.$ = {};
    if (!manifest.$['xmlns:tools']) {
      manifest.$['xmlns:tools'] = 'http://schemas.android.com/tools';
    }

    const mainApp = AndroidConfig.Manifest.getMainApplicationOrThrow(modConfig.modResults);
    if (!mainApp.$) mainApp.$ = {};

    // Disable Android Auto Backup & adb backup completely (Amendment A2 #2)
    mainApp.$['android:allowBackup'] = 'false';
    mainApp.$['android:fullBackupContent'] = '@xml/backup_rules';
    mainApp.$['android:dataExtractionRules'] = '@xml/data_extraction_rules';

    // Explicitly disallow cleartext HTTP at manifest level in addition to networkSecurityConfig
    mainApp.$['android:usesCleartextTraffic'] = 'false';

    if (!isQaCaptureEnabled()) {
      delete mainApp.$['android:debuggable'];
    }

    mainApp.$['tools:replace'] = mergeToolsReplace(mainApp.$['tools:replace'], [
      'android:allowBackup',
    ]);

    // Harden components: set android:exported="false" on every non-launcher component (Amendment A2 #3)
    const componentTags = ['activity', 'activity-alias', 'service', 'receiver', 'provider'];
    componentTags.forEach((tag) => {
      const items = mainApp[tag];
      if (!Array.isArray(items)) return;
      items.forEach((comp) => {
        // eslint-disable-next-line no-param-reassign
        if (!comp.$) comp.$ = {};
        if (tag === 'activity' && isLauncherActivity(comp)) {
          // eslint-disable-next-line no-param-reassign
          comp.$['android:exported'] = 'true';
        } else {
          // eslint-disable-next-line no-param-reassign
          comp.$['android:exported'] = 'false';
        }
      });
    });

    return modConfig;
  });

const withReleaseMinify = (config) =>
  withGradleProperties(config, (modConfig) => {
    const key = 'android.enableMinifyInReleaseBuilds';
    const existing = modConfig.modResults.find(
      (item) => item.type === 'property' && item.key === key
    );
    if (existing) {
      existing.value = 'true';
    } else {
      modConfig.modResults.push({
        type: 'property',
        key,
        value: 'true',
      });
    }
    return modConfig;
  });

const applyQaDebuggableGradle = (contents, env = process.env) => {
  if (!isQaCaptureEnabled(env)) {
    return contents.replace(/^\s*debuggable\s+true\s*\r?\n/gm, '');
  }
  if (/buildTypes\s*\{[\s\S]*?release\s*\{[\s\S]*?debuggable\s+true/.test(contents)) {
    return contents;
  }
  return contents.replace(
    /(buildTypes\s*\{[\s\S]*?release\s*\{\s*\n)/,
    '$1            debuggable true\n'
  );
};

const withQaDebuggableGradle = (config) =>
  withAppBuildGradle(config, (modConfig) => {
    if (isQaCaptureEnabled()) {
      console.warn(
        '[withAndroidHardening] WARNING: EXPO_PUBLIC_QA_CAPTURE=1 enabled; setting debuggable=true for QA build only.'
      );
    }
    modConfig.modResults.contents = applyQaDebuggableGradle(modConfig.modResults.contents);
    return modConfig;
  });

const withAndroidHardening = (config) => {
  config = withHardenedManifest(config);
  config = withBackupExclusionXml(config);
  config = withReleaseMinify(config);
  config = withQaDebuggableGradle(config);
  return config;
};

const plugin = createRunOncePlugin(withAndroidHardening, PLUGIN_NAME, '1.0.0');
plugin.isQaCaptureEnabled = isQaCaptureEnabled;
plugin.applyQaDebuggableGradle = applyQaDebuggableGradle;
module.exports = plugin;
