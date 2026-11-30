import { describe, expect, it } from 'vitest';
import { createScrollFollower } from '../src/lib/scroll-follow';

const scroller = (scrollTop: number, scrollHeight = 1000) => ({ scrollTop, scrollHeight, clientHeight: 500 });

describe('scroll following', () => {
  it('follows within the configured slack when scrolling down', () => {
    const follow = createScrollFollower(72);
    expect(follow(scroller(400))).toBe(false);
    expect(follow(scroller(428))).toBe(false);
    expect(follow(scroller(429))).toBe(true);
  });

  it('pauses on upward movement within the slack and resumes when scrolling back', () => {
    const follow = createScrollFollower(20);
    expect(follow(scroller(500))).toBe(true);
    expect(follow(scroller(490))).toBe(false);
    expect(follow(scroller(489))).toBe(false);
    expect(follow(scroller(490))).toBe(true);
  });

  it('keeps following when the browser clamps to the new end after content shrinks', () => {
    const follow = createScrollFollower(20);
    expect(follow(scroller(500))).toBe(true);
    expect(follow(scroller(400, 902))).toBe(false);
    expect(follow(scroller(399.5, 901))).toBe(true);
    expect(follow(scroller(300, 800))).toBe(true);
  });

  it('uses the configured slack at stationary positions', () => {
    const follow = createScrollFollower(20);
    follow(scroller(500));
    expect(follow(scroller(490))).toBe(false);
    expect(follow(scroller(490))).toBe(true);
    expect(follow(scroller(480))).toBe(false);
    expect(follow(scroller(480))).toBe(false);
  });

  it('keeps separate history for each scroller', () => {
    const first = createScrollFollower(20);
    const second = createScrollFollower(20);
    expect(first(scroller(500))).toBe(true);
    expect(second(scroller(490))).toBe(true);
    expect(first(scroller(490))).toBe(false);
    expect(second(scroller(490))).toBe(true);
  });
});
