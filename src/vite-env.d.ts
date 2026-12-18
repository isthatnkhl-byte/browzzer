/// <reference types="vite/client" />
import type { PreloadBridgeAPI } from "../shared/types";

declare global {
  interface Window {
    vizzardAPI: PreloadBridgeAPI;
  }
}

export {};
