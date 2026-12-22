import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { isValidProfileId, resolveAppPaths, resolveProfilePaths } from '../electron/paths.js';

describe('resolveAppPaths (Installer vs Zero-Trace Portable Mode)', () => {
  it('routes all user data, binaries, and caches to defaultUserDataDir in Installer mode', () => {
    const defaultDir = path.resolve('C:\\Users\\Demo\\AppData\\Roaming\\Spotibai');
    const paths = resolveAppPaths({ portableDir: null, defaultUserDataDir: defaultDir });

    assert.equal(paths.isPortable, false);
    assert.equal(paths.dataDir, defaultDir);
    assert.equal(paths.sessionDataDir, path.join(defaultDir, 'chromium'));
    assert.equal(paths.prefsPath, path.join(defaultDir, 're-zero-prefs.json'));
    assert.equal(paths.dbPath, path.join(defaultDir, 'kaijin.db'));
    assert.equal(paths.mediaCacheDir, path.join(defaultDir, 'media-cache'));
    assert.equal(paths.artworkCacheDir, path.join(defaultDir, 'media-cache', 'artwork'));
    assert.equal(paths.backgroundsDir, path.join(defaultDir, 'backgrounds'));
    assert.equal(paths.profilesDir, path.join(defaultDir, 'profiles'));
    assert.equal(paths.logPath, path.join(defaultDir, 'spotibai-backend.log'));
    assert.equal(paths.binDir, path.join(defaultDir, 'bin'));
    assert.equal(paths.userYtDlpPath, path.join(defaultDir, 'bin', 'yt-dlp.exe'));
    assert.equal(paths.innertubeCacheDir, path.join(defaultDir, 'cache', 'innertube'));
    assert.equal(
      paths.soundcloudCachePath,
      path.join(defaultDir, 'cache', 'soundcloud-client.json'),
    );
    assert.equal('lavalinkSecretPath' in paths, false);
    assert.equal('pidDir' in paths, false);
  });

  it('routes all user data, binaries, and caches into <PORTABLE_EXECUTABLE_DIR>\\data in Portable mode', () => {
    const usbDir = path.resolve('E:\\SpotibaiPortable');
    const defaultDir = path.resolve('C:\\Users\\Demo\\AppData\\Roaming\\Spotibai');
    const paths = resolveAppPaths({ portableDir: usbDir, defaultUserDataDir: defaultDir });

    const expectedData = path.join(usbDir, 'data');
    assert.equal(paths.isPortable, true);
    assert.equal(paths.dataDir, expectedData);
    assert.equal(paths.sessionDataDir, path.join(expectedData, 'chromium'));
    assert.equal(paths.prefsPath, path.join(expectedData, 're-zero-prefs.json'));
    assert.equal(paths.dbPath, path.join(expectedData, 'kaijin.db'));
    assert.equal(paths.mediaCacheDir, path.join(expectedData, 'media-cache'));
    assert.equal(paths.artworkCacheDir, path.join(expectedData, 'media-cache', 'artwork'));
    assert.equal(paths.backgroundsDir, path.join(expectedData, 'backgrounds'));
    assert.equal(paths.profilesDir, path.join(expectedData, 'profiles'));
    assert.equal(paths.logPath, path.join(expectedData, 'spotibai-backend.log'));
    assert.equal(paths.binDir, path.join(expectedData, 'bin'));
    assert.equal(paths.userYtDlpPath, path.join(expectedData, 'bin', 'yt-dlp.exe'));
    assert.equal(paths.innertubeCacheDir, path.join(expectedData, 'cache', 'innertube'));
    assert.equal(
      paths.soundcloudCachePath,
      path.join(expectedData, 'cache', 'soundcloud-client.json'),
    );
    assert.ok(!paths.dataDir.startsWith(defaultDir), 'Must never touch APPDATA in portable mode');
    assert.ok(paths.userYtDlpPath.startsWith(expectedData), 'userYtDlpPath must stay inside portable dataDir');
    assert.ok(paths.innertubeCacheDir.startsWith(expectedData), 'innertubeCacheDir must stay inside portable dataDir');
    assert.ok(paths.soundcloudCachePath.startsWith(expectedData), 'soundcloudCachePath must stay inside portable dataDir');
    assert.ok(paths.profilesDir.startsWith(expectedData), 'profilesDir must stay inside portable dataDir');

    const profilePaths = resolveProfilePaths(paths, 'profile-abc_123');
    assert.equal(profilePaths.rootDir, path.join(expectedData, 'profiles', 'profile-abc_123'));
    assert.equal(
      profilePaths.backgroundsDir,
      path.join(expectedData, 'profiles', 'profile-abc_123', 'backgrounds'),
    );
    assert.equal(isValidProfileId('../evil'), false);
    assert.equal(isValidProfileId('a/b'), false);
    assert.throws(() => resolveProfilePaths(paths, '../evil'), /Invalid profile ID/);
  });
});
