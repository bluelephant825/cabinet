export interface TtsVoiceOption {
  id: string;
  name: string;
  lang: string;
}

export interface TtsStatusSnapshot {
  state: "idle" | "playing" | "paused";
  index: number;
  total: number;
  currentText: string;
  rate: number;
  voiceId: string;
  usingNativeFallback: boolean;
}

/**
 * Split chapter prose into clean, listenable sentences for Read Aloud.
 */
export function splitIntoSpeechSentences(rawText: string): string[] {
  const paragraphs = rawText
    .replace(/\r\n/g, "\n")
    .split(/\n{2,}/)
    .map((p) => p.replace(/\s+/g, " ").trim())
    .filter(Boolean);

  const sentences: string[] = [];
  for (const para of paragraphs) {
    const parts = para.split(/(?<=[.!?…]["”’')\]]*)\s+(?=[A-Z0-9“"‘'(\[])/);
    for (const part of parts) {
      const clean = part.trim();
      if (!clean) continue;
      if (clean.length <= 320) {
        sentences.push(clean);
      } else {
        // Chunk very long sentences at clause punctuation or spaces.
        let rest = clean;
        while (rest.length > 320) {
          let cut = rest.lastIndexOf("; ", 300);
          if (cut < 120) cut = rest.lastIndexOf(", ", 300);
          if (cut < 120) cut = rest.lastIndexOf(" ", 300);
          if (cut < 80) cut = 300;
          sentences.push(rest.slice(0, cut + 1).trim());
          rest = rest.slice(cut + 1).trim();
        }
        if (rest) sentences.push(rest);
      }
    }
  }
  return sentences;
}

export interface ReaderTtsCallbacks {
  onStatus: (status: TtsStatusSnapshot) => void;
  onChapterComplete?: () => void;
  onNativeSpeak?: (text: string, opts?: { rate?: number; voice?: string }) => Promise<boolean>;
  onNativeStop?: () => Promise<void>;
}

export class ReaderTtsEngine {
  private sentences: string[] = [];
  private index = 0;
  private state: "idle" | "playing" | "paused" = "idle";
  private rate = 1.0;
  private voiceId = "";
  private usingNativeFallback = false;
  private generation = 0;
  private nativeTimer: number | null = null;
  private callbacks: ReaderTtsCallbacks;

  constructor(callbacks: ReaderTtsCallbacks) {
    this.callbacks = callbacks;
  }

  getVoices(): TtsVoiceOption[] {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) {
      return [];
    }
    try {
      return window.speechSynthesis.getVoices().map((v) => ({
        id: v.voiceURI || v.name,
        name: v.name,
        lang: v.lang,
      }));
    } catch {
      return [];
    }
  }

  private emit() {
    this.callbacks.onStatus({
      state: this.state,
      index: this.index,
      total: this.sentences.length,
      currentText: this.sentences[this.index] ?? "",
      rate: this.rate,
      voiceId: this.voiceId,
      usingNativeFallback: this.usingNativeFallback,
    });
  }

  private clearNativeTimer() {
    if (this.nativeTimer !== null) {
      window.clearTimeout(this.nativeTimer);
      this.nativeTimer = null;
    }
  }

  private cancelHardware() {
    this.clearNativeTimer();
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {}
    }
    if (this.usingNativeFallback && this.callbacks.onNativeStop) {
      void this.callbacks.onNativeStop().catch(() => {});
    }
  }

  loadAndPlay(sentences: string[], startIndex = 0) {
    this.generation++;
    this.cancelHardware();
    this.sentences = sentences.filter((s) => s.trim().length > 0);
    this.index = Math.max(0, Math.min(startIndex, Math.max(0, this.sentences.length - 1)));
    if (this.sentences.length === 0) {
      this.state = "idle";
      this.emit();
      return;
    }
    this.state = "playing";
    this.speakCurrent(this.generation);
  }

  private speakCurrent(gen: number) {
    if (gen !== this.generation || this.state !== "playing") return;
    const text = this.sentences[this.index];
    if (!text) {
      this.state = "idle";
      this.emit();
      this.callbacks.onChapterComplete?.();
      return;
    }

    const hasWebSpeech =
      typeof window !== "undefined" &&
      "speechSynthesis" in window &&
      typeof SpeechSynthesisUtterance !== "undefined";
    const voices = hasWebSpeech ? window.speechSynthesis.getVoices() : [];

    // Prefer Web Speech API when available; fall back to host OS TTS (`say`) if missing/empty voices.
    if (hasWebSpeech && (voices.length > 0 || !this.callbacks.onNativeSpeak)) {
      this.usingNativeFallback = false;
      this.emit();
      try {
        window.speechSynthesis.cancel();
      } catch {}
      const utter = new SpeechSynthesisUtterance(text);
      utter.rate = this.rate;
      if (this.voiceId) {
        const match = voices.find((v) => (v.voiceURI || v.name) === this.voiceId);
        if (match) utter.voice = match;
      }
      utter.onend = () => {
        if (gen !== this.generation || this.state !== "playing") return;
        this.index++;
        if (this.index >= this.sentences.length) {
          this.state = "idle";
          this.index = 0;
          this.emit();
          this.callbacks.onChapterComplete?.();
        } else {
          this.speakCurrent(gen);
        }
      };
      utter.onerror = (ev) => {
        if (gen !== this.generation || this.state !== "playing") return;
        // If browser synthesis fails and host provides native fallback, switch smoothly.
        if (ev.error !== "interrupted" && ev.error !== "canceled" && this.callbacks.onNativeSpeak) {
          this.speakViaNative(gen, text);
          return;
        }
      };
      window.speechSynthesis.speak(utter);
      return;
    }

    if (this.callbacks.onNativeSpeak) {
      this.speakViaNative(gen, text);
      return;
    }

    this.state = "idle";
    this.emit();
  }

  private speakViaNative(gen: number, text: string) {
    this.usingNativeFallback = true;
    this.emit();
    void this.callbacks
      .onNativeSpeak?.(text, { rate: this.rate })
      .then((ok) => {
        if (!ok || gen !== this.generation || this.state !== "playing") return;
        // Estimate sentence duration at ~180 wpm * rate for automatic advance.
        const words = Math.max(1, text.split(/\s+/).length);
        const estMs = Math.max(1400, Math.round((words / (3.0 * this.rate)) * 1000) + 500);
        this.clearNativeTimer();
        this.nativeTimer = window.setTimeout(() => {
          if (gen !== this.generation || this.state !== "playing") return;
          this.index++;
          if (this.index >= this.sentences.length) {
            this.state = "idle";
            this.index = 0;
            this.emit();
            this.callbacks.onChapterComplete?.();
          } else {
            this.speakCurrent(gen);
          }
        }, estMs);
      })
      .catch(() => {});
  }

  pause() {
    if (this.state !== "playing") return;
    this.state = "paused";
    this.generation++;
    this.cancelHardware();
    this.emit();
  }

  resume() {
    if (this.state !== "paused" || this.sentences.length === 0) return;
    this.state = "playing";
    this.generation++;
    this.speakCurrent(this.generation);
  }

  next() {
    if (this.sentences.length === 0) return;
    this.index = Math.min(this.sentences.length - 1, this.index + 1);
    if (this.state === "playing") {
      this.generation++;
      this.cancelHardware();
      this.speakCurrent(this.generation);
    } else {
      this.emit();
    }
  }

  prev() {
    if (this.sentences.length === 0) return;
    this.index = Math.max(0, this.index - 1);
    if (this.state === "playing") {
      this.generation++;
      this.cancelHardware();
      this.speakCurrent(this.generation);
    } else {
      this.emit();
    }
  }

  setRate(rate: number) {
    this.rate = Math.max(0.6, Math.min(2.2, rate));
    if (this.state === "playing") {
      this.generation++;
      this.cancelHardware();
      this.speakCurrent(this.generation);
    } else {
      this.emit();
    }
  }

  setVoice(voiceId: string) {
    this.voiceId = voiceId;
    if (this.state === "playing") {
      this.generation++;
      this.cancelHardware();
      this.speakCurrent(this.generation);
    } else {
      this.emit();
    }
  }

  stop() {
    this.generation++;
    this.cancelHardware();
    this.state = "idle";
    this.index = 0;
    this.emit();
  }
}
