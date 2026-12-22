import type { DesktopApi } from '@downloader/shared';

declare global {
  interface Window {
    downloader: DesktopApi;
  }
}

export {};
