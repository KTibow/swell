// The background's field of hills at one moment: every number ui/looks.js draws it from, by the shader's own names, each in a flat array. A song that
// was prepared has these as tracks (tracks.js), planned by prep/swell_prep/field.py, which says what each of them means. For any other they're made
// from what's heard (live.js).

// Turned off, and before the first song: one of its layouts with nothing playing.
export const STILL = Object.freeze({
    bump: [0.39, 0.341, 0.414, 0.94, 0.444, 0.237, 0.622, 1.197, -0.316, 0.01, 0.867, -0.36, 0.76, 0.151, -0.021,
        0.115, 0.234, -0.091, 0.318, 0.381, 0.288, 0.572, 0.637, 0.15, 0.771, 0.816, 0.214, 0.976, 1.012, 0.007],
    shape: [6.436, -1.044, 4.281, 4.392, -0.583, 9.385, 7.142, -2.551, 6.635, 5.556, -0.028, 13.85, 11.038, 2.831, 7.018,
        30.741, -7.017, 7.24, 27.985, -10.232, 9.271, 35.507, -4.357, 5.701, 30.72, -0.715, 6.41, 32.315, -1.932, 6.817],
    base: [1.369, -1.007, 1.45],
    wave: [2.132, 5.366, 2.595, 5.472],
    zoom: [1],
    lead: [0.5, 0.6, 0.5, 0.6],
    there: [0],
    level: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    swing: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
});

// Whether these numbers can draw a look that has this one standing still: an older or newer prep may have stored something else.
export const isField = (values, still) => Object.keys(still).every(name => values[name]?.length === still[name].length);

export function blendFields(a, b, t) {
    const mix = (name, x) => b[name].map((to, i) => a[name][i] + (to - a[name][i]) * x);
    const out = Object.fromEntries(Object.keys(b).map(name => [name, mix(name, t)]));
    if (out.there?.[0] > 0)
        out.lead = mix('lead', t * b.there[0] / out.there[0]);     // comes and goes where it is, instead of sliding there from the place it has while there's none
    return out;
}
