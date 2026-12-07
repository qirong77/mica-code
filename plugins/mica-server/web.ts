import { listSessionServiceMachines } from '@packages/mica-config/sessionServiceConfig.js';
import type { PluginWebContext, PluginWebHandler } from '@packages/mica-plugin/index.js';

/**
 * Composer-facing read model for registered computers.
 *
 * This deliberately reads the account-level machine registry rather than the
 * local Connections address book. Registration owns computer identity; the
 * optional runtimeUrl only tells peers where that computer's Mica UI lives.
 */
export default function createWeb(context: PluginWebContext): PluginWebHandler {
  return {
    queries: {
      machines: async (_params, { signal }) => {
        const settings = context.settings.get();
        const serverUrl = typeof settings.serverUrl === 'string' ? settings.serverUrl.trim() : '';
        const currentMachineName =
          typeof settings.machineName === 'string' ? settings.machineName.trim() : '';
        const currentRuntimeUrl =
          typeof settings.runtimeUrl === 'string' ? settings.runtimeUrl.trim() : '';
        if (!serverUrl) {
          return {
            configured: false,
            currentMachineName,
            currentRuntimeUrl,
            machines: [],
          };
        }
        try {
          const machines = await listSessionServiceMachines(
            serverUrl,
            (url, init) => fetch(url, { ...init, signal }),
          );
          signal.throwIfAborted();
          return {
            configured: true,
            currentMachineName,
            currentRuntimeUrl,
            machines,
          };
        } catch (error) {
          if (signal.aborted) throw error;
          return {
            configured: true,
            currentMachineName,
            currentRuntimeUrl,
            machines: [],
            error: error instanceof Error ? error.message : String(error),
          };
        }
      },
    },
  };
}
