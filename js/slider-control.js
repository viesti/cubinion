// Independent multi-touch vertical bidirectional thumb slider using Pointer Events.

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function vibrateTick() {
  if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
    try {
      navigator.vibrate(8);
    } catch {
      // Ignore vibration failures on unsupported devices.
    }
  }
}

export class ThumbSlider {
  constructor(trackEl, options = {}) {
    this.trackEl = trackEl;
    this.thumbEl = trackEl.querySelector('.slider-thumb');
    this.fillEl = trackEl.querySelector('.slider-fill');
    this.onChange = options.onChange ?? (() => {});
    this.springReturn = options.springReturn ?? true;
    this.deadzone = options.deadzone ?? 6;

    this.value = 0;
    this.activePointerId = null;
    this._lastNonZeroSign = 0;

    this._onPointerDown = this._onPointerDown.bind(this);
    this._onPointerMove = this._onPointerMove.bind(this);
    this._onPointerUp = this._onPointerUp.bind(this);
    this._onKeyDown = this._onKeyDown.bind(this);

    this.trackEl.addEventListener('pointerdown', this._onPointerDown);
    this.trackEl.addEventListener('pointermove', this._onPointerMove);
    this.trackEl.addEventListener('pointerup', this._onPointerUp);
    this.trackEl.addEventListener('pointercancel', this._onPointerUp);
    this.trackEl.addEventListener('lostpointercapture', this._onPointerUp);
    this.trackEl.addEventListener('keydown', this._onKeyDown);

    this._render(0);
  }

  setSpringReturn(enabled) {
    this.springReturn = Boolean(enabled);
  }

  setDeadzone(deadzone) {
    this.deadzone = clamp(Number(deadzone) || 0, 0, 50);
  }

  setValue(nextValue, { emit = true } = {}) {
    const clamped = Math.round(clamp(Number(nextValue) || 0, -100, 100));
    const normalized = clamped === 0 ? 0 : clamped;
    const changed = normalized !== this.value;
    this.value = normalized;
    this._render(this.value);
    if (emit && changed) {
      this.onChange(this.value);
    }
  }

  reset({ emit = true } = {}) {
    this.activePointerId = null;
    this.trackEl.classList.remove('is-dragging');
    this._lastNonZeroSign = 0;
    this.setValue(0, { emit });
  }

  destroy() {
    this.trackEl.removeEventListener('pointerdown', this._onPointerDown);
    this.trackEl.removeEventListener('pointermove', this._onPointerMove);
    this.trackEl.removeEventListener('pointerup', this._onPointerUp);
    this.trackEl.removeEventListener('pointercancel', this._onPointerUp);
    this.trackEl.removeEventListener('lostpointercapture', this._onPointerUp);
    this.trackEl.removeEventListener('keydown', this._onKeyDown);
  }

  _valueFromClientY(clientY) {
    const rect = this.trackEl.getBoundingClientRect();
    const thumbHeight = this.thumbEl ? this.thumbEl.getBoundingClientRect().height : 56;
    const usableHalf = Math.max(1, (rect.height - thumbHeight) / 2);
    const centerY = rect.top + rect.height / 2;
    const deltaY = centerY - clientY;
    const raw = clamp(Math.round((deltaY / usableHalf) * 100), -100, 100);
    if (Math.abs(raw) < this.deadzone) {
      return 0;
    }
    return raw;
  }

  _updateFromPointer(clientY) {
    const next = this._valueFromClientY(clientY);
    const sign = Math.sign(next);
    if (sign !== this._lastNonZeroSign && (sign === 0 || this._lastNonZeroSign !== 0)) {
      vibrateTick();
    }
    this._lastNonZeroSign = sign;
    this.setValue(next, { emit: true });
  }

  _onPointerDown(event) {
    if (this.activePointerId !== null) {
      return;
    }
    if (event.button !== undefined && event.button !== 0 && event.pointerType === 'mouse') {
      return;
    }
    event.preventDefault();
    this.activePointerId = event.pointerId;
    this.trackEl.classList.add('is-dragging');
    this.trackEl.focus?.({ preventScroll: true });

    try {
      this.trackEl.setPointerCapture(event.pointerId);
    } catch {
      // Ignore capture failures in synthetic pointer environments.
    }

    this._updateFromPointer(event.clientY);
  }

  _onPointerMove(event) {
    if (this.activePointerId !== event.pointerId) {
      return;
    }
    event.preventDefault();
    this._updateFromPointer(event.clientY);
  }

  _onPointerUp(event) {
    if (this.activePointerId !== event.pointerId) {
      return;
    }
    this.activePointerId = null;
    this.trackEl.classList.remove('is-dragging');

    try {
      if (this.trackEl.hasPointerCapture?.(event.pointerId)) {
        this.trackEl.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Ignore release failures.
    }

    if (this.springReturn) {
      if (this.value !== 0) {
        vibrateTick();
      }
      this._lastNonZeroSign = 0;
      this.setValue(0, { emit: true });
    }
  }

  _onKeyDown(event) {
    let handled = true;
    switch (event.key) {
      case 'ArrowUp':
        this.setValue(this.value + 10);
        break;
      case 'ArrowDown':
        this.setValue(this.value - 10);
        break;
      case 'PageUp':
        this.setValue(this.value + 25);
        break;
      case 'PageDown':
        this.setValue(this.value - 25);
        break;
      case 'Home':
        this.setValue(100);
        break;
      case 'End':
        this.setValue(-100);
        break;
      case '0':
      case ' ':
      case 'Enter':
        this.setValue(0);
        break;
      default:
        handled = false;
    }
    if (handled) {
      event.preventDefault();
    }
  }

  _render(value) {
    const pct = clamp(value, -100, 100);
    // Track spans 0% (top = +100) to 100% (bottom = -100), keeping thumb center mapped inside padded area.
    const posFromTop = 50 - pct / 2;
    this.trackEl.style.setProperty('--thumb-pct', String(pct));
    this.trackEl.style.setProperty('--thumb-pos', `${posFromTop}%`);
    this.trackEl.setAttribute('aria-valuenow', String(pct));

    this.trackEl.classList.toggle('is-forward', pct > 0);
    this.trackEl.classList.toggle('is-reverse', pct < 0);

    if (this.fillEl) {
      const mag = Math.abs(pct) / 2;
      if (pct >= 0) {
        this.fillEl.style.top = `${50 - mag}%`;
        this.fillEl.style.height = `${mag}%`;
      } else {
        this.fillEl.style.top = '50%';
        this.fillEl.style.height = `${mag}%`;
      }
    }
  }
}
