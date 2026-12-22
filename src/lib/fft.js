// Radix-2 FFT for real input, reusing every buffer. Runs ~60 times a second in the helper process.
export class RealFFT {
    constructor(n) {
        this.n = n;
        this.re = new Float64Array(n);
        this.im = new Float64Array(n);
        this.cos = new Float64Array(n / 2);
        this.sin = new Float64Array(n / 2);
        for (let i = 0; i < n / 2; i++) {
            this.cos[i] = Math.cos(2 * Math.PI * i / n);
            this.sin[i] = Math.sin(2 * Math.PI * i / n);
        }
        this.rev = new Uint32Array(n);
        const bits = Math.log2(n);
        for (let i = 0; i < n; i++) {
            let r = 0;
            for (let b = 0; b < bits; b++)
                r |= ((i >> b) & 1) << (bits - 1 - b);
            this.rev[i] = r;
        }
    }

    // Input length n. Afterwards this.re / this.im hold the spectrum.
    transform(input) {
        const {n, re, im, rev, cos, sin} = this;
        for (let i = 0; i < n; i++) {
            re[rev[i]] = input[i];
            im[i] = 0;
        }
        for (let size = 2; size <= n; size *= 2) {
            const half = size >> 1, step = n / size;
            for (let s = 0; s < n; s += size) {
                for (let j = 0, k = 0; j < half; j++, k += step) {
                    const a = s + j, b = a + half;
                    const tr = re[b] * cos[k] + im[b] * sin[k];
                    const ti = im[b] * cos[k] - re[b] * sin[k];
                    re[b] = re[a] - tr;
                    im[b] = im[a] - ti;
                    re[a] += tr;
                    im[a] += ti;
                }
            }
        }
    }
}
