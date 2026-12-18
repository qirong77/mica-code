import type { TurnPolicy } from '@packages/mica-common/index.js';
import type { RuntimeInput } from '@packages/mica-runtime/index.js';

/** Capabilities are bound to a reserved run, never to the currently selected tab. */
export function turnControl(interrupt: () => void) {
  let policy: TurnPolicy | undefined;
  return {
    control(next: TurnPolicy) {
      if (policy) throw new Error('已有插件接管本轮验收');
      policy = next;
      return interrupt;
    },
    get policy() {
      return policy;
    },
    steer(input: RuntimeInput) {
      if (input.source === 'ui') policy?.steer?.(input.text);
      if (input.source === 'command') policy?.steer?.(input.displayText ?? input.text);
    },
  };
}
