type Scroller = { scrollTop: number; scrollHeight: number; clientHeight: number };

/** Returns a function that reports whether to follow new output, treating upward motion as a pause so updates cannot pull the reader back. */
export function createScrollFollower(slack: number) {
  let previousTop: number | undefined;
  return ({ scrollTop, scrollHeight, clientHeight }: Scroller) => {
    const movingUp = previousTop !== undefined && scrollTop < previousTop;
    previousTop = scrollTop;
    // A shrinking scroll area can clamp scrollTop to its new end.
    return scrollHeight - clientHeight - scrollTop < (movingUp ? 2 : slack);
  };
}
