/**
 * VideoSync - keeps "locked" uploaded videos (texture, mask, displacement)
 * playing in step: same playback rate, same start, shared play/pause/seek.
 *
 * The locked video with the shortest (trimmed) duration is the reference
 * clock. When it reaches its end every locked video restarts from 0, so
 * longer videos are cut to the shortest one's length.
 *
 * Lock state lives in stateManager (videoLockTexture / videoLockMask /
 * videoLockDisplace) so it is saved with the workspace and settings.
 */
class VideoSync {
  constructor() {
    this.entries = [
      {
        key: 'videoLockTexture',
        isTexture: true,
        sampler: () => (typeof imageSampler !== 'undefined' ? imageSampler : null),
        // Only the uploaded (custom) texture has a lock button
        active: () => (stateManager.get('textureMode') || 'default') === 'custom'
      },
      {
        key: 'videoLockMask',
        sampler: () => (typeof maskSampler !== 'undefined' ? maskSampler : null),
        active: () => stateManager.get('maskMode') === 'custom'
      },
      {
        key: 'videoLockDisplace',
        sampler: () => (typeof displaceSampler !== 'undefined' ? displaceSampler : null),
        active: () => true
      }
    ];
    this._lastPlaying = new Map();
    this._seeking = false;

    // Locking a video restarts the whole group together
    for (const entry of this.entries) {
      stateManager.subscribe(entry.key, (locked) => {
        if (locked) this.restartGroup();
      });
    }
  }

  /** stateManager key for a sampler's lock, or null if it can't be locked. */
  keyForSampler(sampler) {
    const entry = this.entries.find(e => e.sampler() === sampler);
    return entry ? entry.key : null;
  }

  _effectiveDuration(entry, sampler) {
    let dur = sampler.getVideoDuration();
    if (!(dur > 0 && isFinite(dur))) {
      const elt = sampler.video && sampler.video.elt;
      dur = elt ? elt.duration : 0;
    }
    if (entry.isTexture) dur *= (stateManager.get('loopTrim') ?? 100) / 100;
    return dur > 0 && isFinite(dur) ? dur : 0;
  }

  /** Locked videos that are loaded and in use. */
  _group() {
    const group = [];
    for (const entry of this.entries) {
      if (!stateManager.get(entry.key) || !entry.active()) continue;
      const sampler = entry.sampler();
      if (!sampler || !sampler.hasVideo() || !sampler.video || !sampler.video.elt) continue;
      const duration = this._effectiveDuration(entry, sampler);
      if (duration <= 0) continue;
      group.push({ entry, sampler, elt: sampler.video.elt, duration });
    }
    return group.length >= 2 ? group : [];
  }

  /** True while the texture video is driven by the sync group (disables its trim crossfade). */
  isTextureGrouped() {
    if (this._timelineDriven()) {
      const sm = this.entries[0].sampler();
      return !!(sm && sm.hasVideo());
    }
    return this._group().some(m => m.entry.isTexture);
  }

  // ── Animation mode: videos follow the motion timeline ──────────

  _timeline() {
    return typeof window !== 'undefined' ? window.animationController : null;
  }

  /** True while animation mode is on (and not exporting): the timeline is the clock. */
  _timelineDriven() {
    const tl = this._timeline();
    return !!(tl && tl.motionEnabled) && !this._isExporting();
  }

  /** Loaded videos that follow the timeline (texture, custom mask, displacement). */
  _timelineMembers() {
    const out = [];
    for (const entry of this.entries) {
      if (entry.key === 'videoLockMask' && stateManager.get('maskMode') !== 'custom') continue;
      const sampler = entry.sampler();
      if (!sampler || !sampler.hasVideo() || !sampler.video || !sampler.video.elt) continue;
      const duration = this._effectiveDuration(entry, sampler);
      if (duration <= 0) continue;
      out.push({ entry, sampler, elt: sampler.video.elt, duration });
    }
    return out;
  }

  _textureRate() {
    return (typeof app !== 'undefined' && app && app._getTexturePlaybackRate) ? app._getTexturePlaybackRate() : 1;
  }

  /** Video time for timeline time t (texture uses its playback speed; others 1x). */
  timelineVideoTime(entry, duration, t) {
    const rate = entry.isTexture ? this._textureRate() : 1;
    return duration > 0 ? (t * rate) % duration : 0;
  }

  /** Timeline length that fits the film: texture video, else mask, else displacement. 0 if none. */
  filmDuration() {
    const members = this._timelineMembers();
    const m = members.find(x => x.entry.isTexture) || members[0];
    if (!m) return 0;
    const d = m.entry.isTexture ? m.duration / this._textureRate() : m.duration;
    return d > 0 && isFinite(d) ? Math.round(d * 10) / 10 : 0;
  }

  /** Export helper: video times (by sampler) for timeline time t. */
  exportTimes(t) {
    return this._timelineMembers().map(m => ({ sampler: m.sampler, time: this.timelineVideoTime(m.entry, m.duration, t) }));
  }

  _driveFromTimeline() {
    const tl = this._timeline();
    const members = this._timelineMembers();
    if (!this._wasDriven) {
      // Remember who was playing so leaving animation mode restores it
      this._prePlaying = new Map(members.map(m => [m.entry.key, m.sampler.isPlaying]));
      this._wasDriven = true;
    }
    const playing = !!tl.isPlaying;
    for (const m of members) {
      const rate = m.entry.isTexture ? this._textureRate() : 1;
      if (Math.abs(m.elt.playbackRate - rate) > 0.001) m.elt.playbackRate = rate;
      const target = this.timelineVideoTime(m.entry, m.duration, tl.currentTime);
      this._setPlaying(m, playing);
      if (m.elt.seeking) continue;
      // Wrap-aware distance on the video's own loop length
      let diff = Math.abs(m.elt.currentTime - target);
      diff = Math.min(diff, Math.abs(m.duration - diff));
      const beyondTrim = m.elt.currentTime >= m.duration + 0.01;
      const tolerance = playing ? 0.15 : 0.02;
      if (beyondTrim || diff > tolerance) this._setTime(m, target);
    }
  }

  _releaseTimeline() {
    if (!this._wasDriven) return;
    this._wasDriven = false;
    const prev = this._prePlaying || new Map();
    for (const m of this._timelineMembers()) {
      this._setPlaying(m, prev.get(m.entry.key) ?? m.sampler.isPlaying);
    }
    this._lastPlaying.clear();
  }

  _rate(group) {
    const textureLocked = group.some(m => m.entry.isTexture);
    if (textureLocked && typeof app !== 'undefined' && app && app._getTexturePlaybackRate) {
      return app._getTexturePlaybackRate();
    }
    return 1;
  }

  _isExporting() {
    return typeof app !== 'undefined' && app && app.renderer && app.renderer._exportInProgress;
  }

  /** Jump a video to time t and refresh its sampled frame once decoded. */
  _setTime(member, t) {
    const { sampler, elt } = member;
    const target = Math.max(0, Math.min(t, (elt.duration || t) - 0.001));
    const onSeeked = () => {
      elt.removeEventListener('seeked', onSeeked);
      sampler.updateVideoBuffer();
      sampler._cacheValid = false;
      sampler._lastFrameTime = -1;
    };
    elt.addEventListener('seeked', onSeeked);
    elt.currentTime = target;
  }

  _setPlaying(member, playing) {
    const { sampler } = member;
    if (playing && !sampler.isPlaying) sampler.play();
    else if (!playing && sampler.isPlaying) sampler.pause();
  }

  /** Restart every locked video from 0 (keeps the current play state). */
  restartGroup() {
    const group = this._group();
    if (!group.length) return;
    const playing = group.some(m => m.sampler.isPlaying);
    for (const m of group) {
      this._setTime(m, 0);
      this._setPlaying(m, playing);
    }
    this._rememberPlayState(group);
  }

  /**
   * Called by ImageSampler.seek for user seeks: move the whole group to the
   * same time (wrapped to the shortest video's length).
   */
  onSeek(sampler, time) {
    if (this._seeking || this._isExporting()) return;
    const group = this._group();
    if (!group.some(m => m.sampler === sampler)) return;
    const period = Math.min(...group.map(m => m.duration));
    const t = period > 0 ? time % period : 0;
    this._seeking = true;
    for (const m of group) {
      if (m.sampler !== sampler) this._setTime(m, t);
    }
    this._seeking = false;
  }

  _rememberPlayState(group) {
    this._lastPlaying.clear();
    for (const m of group) this._lastPlaying.set(m.entry.key, m.sampler.isPlaying);
  }

  /** Call once per frame. */
  update() {
    if (this._isExporting()) return;
    if (this._timelineDriven()) {
      this._driveFromTimeline();
      return;
    }
    this._releaseTimeline();
    const group = this._group();
    if (!group.length) {
      this._lastPlaying.clear();
      return;
    }

    // Play / pause: a change on any locked video applies to all of them
    let playing = null;
    for (const m of group) {
      const last = this._lastPlaying.get(m.entry.key);
      if (last !== undefined && last !== m.sampler.isPlaying) playing = m.sampler.isPlaying;
    }
    if (playing === null) playing = group.some(m => m.sampler.isPlaying);
    for (const m of group) this._setPlaying(m, playing);

    // Same speed for everyone
    const rate = this._rate(group);
    for (const m of group) {
      if (Math.abs(m.elt.playbackRate - rate) > 0.001) m.elt.playbackRate = rate;
    }

    // Reference clock = shortest video; loop everything at its end
    let ref = group[0];
    for (const m of group) if (m.duration < ref.duration) ref = m;
    let t = ref.elt.currentTime;
    if (t >= ref.duration - 0.01 && ref.duration < (ref.elt.duration || Infinity) - 0.01) {
      // Reference is a trimmed texture: wrap manually at the trim point
      t = 0;
      this._setTime(ref, 0);
    }

    const tolerance = playing ? 0.15 : 0.04;
    for (const m of group) {
      if (m === ref || m.elt.seeking) continue;
      if (Math.abs(m.elt.currentTime - t) > tolerance) this._setTime(m, t);
    }

    this._rememberPlayState(group);
  }
}

let videoSync = null;
