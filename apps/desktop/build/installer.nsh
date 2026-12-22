!macro customUnInstall
  Delete "$APPDATA\UniversalDownloader\auth.json"
  Delete "$APPDATA\UniversalDownloader\connection.json"
  Delete "$APPDATA\UniversalDownloader\cookies.enc"
  Delete "$APPDATA\UniversalDownloader\settings.json"
  Delete "$APPDATA\UniversalDownloader\tasks.json"
  Delete "$APPDATA\UniversalDownloader\native-host.cmd"
  Delete "$APPDATA\UniversalDownloader\native-host.sh"
  RMDir /r "$APPDATA\UniversalDownloader\bin"
  Delete "$APPDATA\Google\Chrome\NativeMessagingHosts\com.universaldownloader.host.json"
  Delete "$LOCALAPPDATA\Microsoft\Edge\NativeMessagingHosts\com.universaldownloader.host.json"
  DeleteRegKey HKCU "Software\Google\Chrome\NativeMessagingHosts\com.universaldownloader.host"
  DeleteRegKey HKCU "Software\Microsoft\Edge\NativeMessagingHosts\com.universaldownloader.host"
!macroend
