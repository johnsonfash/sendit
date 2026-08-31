import { describe, expect, it } from 'vitest';
import { prettifyAndroidModel } from '@/lib/device';

describe('Android model names', () => {
  it('maps Samsung part numbers to names people recognise', () => {
    expect(prettifyAndroidModel('SM-S928B')).toBe('Galaxy S24 Ultra');
    expect(prettifyAndroidModel('SM-S921U')).toBe('Galaxy S24');
    expect(prettifyAndroidModel('SM-F956U1')).toBe('Galaxy Z Fold6');
  });

  it('keeps unknown Samsung codes visible instead of hiding them', () => {
    const out = prettifyAndroidModel('SM-Z999X');
    expect(out).toContain('Galaxy');
    expect(out).toContain('SM-Z999X');
  });

  it('passes through vendors that already report friendly names', () => {
    expect(prettifyAndroidModel('Pixel 9 Pro')).toBe('Pixel 9 Pro');
    expect(prettifyAndroidModel('OnePlus 12')).toBe('OnePlus 12');
  });

  it('leaves numeric Xiaomi-style codes alone rather than guessing', () => {
    expect(prettifyAndroidModel('23127PN0CG')).toBe('23127PN0CG');
  });

  it('handles an empty model without throwing', () => {
    expect(prettifyAndroidModel('')).toBe('');
    expect(prettifyAndroidModel('   ')).toBe('');
  });
});
