const nativeOrigin = process.argv.find((argument) => argument.startsWith('chrome-extension://'));

if (process.argv.includes('--cleanup-local-data')) {
  void import('./maintenance')
    .then(({ cleanupLocalData }) => cleanupLocalData({
      confirmed: process.argv.includes('--confirm-cleanup'),
    }))
    .then(() => process.exit(0))
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : '清理失败');
      process.exit(1);
    });
} else if (process.argv.includes('--native-messaging') || nativeOrigin) {
  void import('./native-host').then(({ runNativeHost }) => runNativeHost(nativeOrigin));
} else {
  void import('./app-main');
}
