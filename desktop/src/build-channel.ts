// Compile-time channel, set only by the desktop bundler. Environment changes
// after installation cannot turn an experimental build into a stable one.
export function desktopIdentity(experimental: boolean) {
  return Object.freeze(experimental ? {
    name: 'FreeLLMAPI Experimental', appId: 'com.freellmapi.experimental',
    dataDirectory: 'FreeLLMAPI Experimental', defaultPort: 31416, experimental: true,
  } : {
    name: 'FreeLLMAPI', appId: 'com.freellmapi.desktop',
    dataDirectory: 'FreeLLMAPI', defaultPort: 31415, experimental: false,
  });
}
export const desktopChannel = desktopIdentity(process.env.FREEAPI_BUILD_CHANNEL === 'experimental');
