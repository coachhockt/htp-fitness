const { getDefaultConfig } = require('expo/metro-config');

const config = getDefaultConfig(__dirname);

config.resolver.sourceExts.push('cjs');

// Firebase's login module must load exactly once. With Metro's newer "package
// exports" lookup on, Firebase can load twice and fail with
// "Component auth has not been registered yet". React Native 0.88 itself needs
// package exports ON, so we turn the old lookup back on ONLY for Firebase.
config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (
    moduleName === 'firebase' ||
    moduleName.startsWith('firebase/') ||
    moduleName.startsWith('@firebase/')
  ) {
    return context.resolveRequest(
      { ...context, unstable_enablePackageExports: false },
      moduleName,
      platform
    );
  }
  return context.resolveRequest(context, moduleName, platform);
};

module.exports = config;
