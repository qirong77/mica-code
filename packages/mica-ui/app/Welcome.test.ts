import { describe, expect, it } from 'vitest';
import {
  WELCOME_ICON_HEIGHT,
  WELCOME_ICON_LINES,
  WELCOME_ICON_WIDTH,
  WELCOME_TAGLINE,
  WELCOME_TEXT_WIDTH,
  WELCOME_TIP,
  WELCOME_TITLE,
  getWelcomeLayout,
  hasWelcomeContent,
} from './Welcome.js';

describe('Welcome layout', () => {
  it('keeps the icon only when the terminal is wide and tall enough', () => {
    expect(getWelcomeLayout(80, 24).showIcon).toBe(true);
    expect(getWelcomeLayout(71, 18).showIcon).toBe(true);
    expect(getWelcomeLayout(70, 24).showIcon).toBe(false);
    expect(getWelcomeLayout(80, 17).showIcon).toBe(false);
  });

  it('falls back to a standard terminal when the size is missing', () => {
    expect(getWelcomeLayout(undefined, undefined).showIcon).toBe(true);
    expect(getWelcomeLayout(Number.NaN, Number.NaN).showIcon).toBe(true);
  });
});

describe('Welcome content', () => {
  it('hides the welcome once the conversation has anything to show', () => {
    expect(hasWelcomeContent([], '', [])).toBe(false);
    expect(hasWelcomeContent([{}], '', [])).toBe(true);
    expect(hasWelcomeContent([], 'partial', [])).toBe(true);
    expect(hasWelcomeContent([], '', ['queued'])).toBe(true);
  });

  it('keeps the icon compact and made of half-block characters', () => {
    expect(WELCOME_ICON_WIDTH).toBe(25);
    expect(WELCOME_ICON_HEIGHT).toBe(10);
    for (const line of WELCOME_ICON_LINES) {
      expect(line).toMatch(/^[ █▀▄]+$/);
      expect([...line].length).toBeLessThanOrEqual(WELCOME_ICON_WIDTH);
    }
  });

  it('fits the full welcome into an 80-column terminal', () => {
    const widestText = Math.max([...WELCOME_TITLE].length, [...WELCOME_TAGLINE].length, [...WELCOME_TIP].length);
    expect(widestText).toBe(WELCOME_TEXT_WIDTH);
    expect(4 + WELCOME_ICON_WIDTH + 3 + WELCOME_TEXT_WIDTH).toBeLessThanOrEqual(80);
  });
});
