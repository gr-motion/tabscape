/**
 * WorldTiling - helpers for Global Scale (zoom out onto an infinite canvas).
 *
 * When the view is zoomed out, the composition (texture, mask, auto motion)
 * would end at the edges of the original layout. Instead we treat each of
 * those layers as periodic so copies of it fill the surrounding canvas.
 */
const WorldTiling = {
  /**
   * Minimum-image wrap: map a delta into [-p/2, p/2] so a periodic source
   * influences a point through its nearest copy.
   */
  wrap(d, p) {
    return p > 0 ? d - p * Math.round(d / p) : d;
  },

  /**
   * Visit every copy of a periodic point source whose distance from the
   * sample point may be within `reach`. Calls fn(dx, dy) with the delta from
   * that copy to the sample point. Non-periodic sources visit once.
   */
  forEachImage(dx, dy, period, reach, fn) {
    if (!period || !(period.x > 0) || !(period.y > 0)) {
      fn(dx, dy);
      return;
    }
    const px = period.x, py = period.y;
    const bx = this.wrap(dx, px), by = this.wrap(dy, py);
    const nx = Math.ceil(reach / px), ny = Math.ceil(reach / py);
    for (let iy = -ny; iy <= ny; iy++) {
      const ddy = by + iy * py;
      if (Math.abs(ddy) > reach) continue;
      for (let ix = -nx; ix <= nx; ix++) {
        const ddx = bx + ix * px;
        if (Math.abs(ddx) > reach) continue;
        fn(ddx, ddy);
      }
    }
  }
};
