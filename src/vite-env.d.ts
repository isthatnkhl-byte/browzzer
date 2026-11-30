/// <reference types="vite/client" />
import type { PreloadBridgeAPI } from "../shared/types";

declare global {
  interface Window {
    browzzerAPI: PreloadBridgeAPI;
  }
}

export {};
