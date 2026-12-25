#include "eq_convolver.h"

#include <math.h>
#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>

/** The response is cut into pieces of this length, and so is the past sound. */
#define BLOCK 512
/** Twice the block, so that a piece never wraps around. */
#define FFT (2 * BLOCK)

/** Four samples at once. The compilers turn this into one instruction each. */
typedef float f4 __attribute__((vector_size(16), aligned(4), may_alias));

static inline f4 load4(const float *from) { return *(const f4 *)from; }
static inline void store4(float *to, f4 value) { *(f4 *)to = value; }

/**
 * Left is the real part and right the imaginary part, so one transform does
 * both sides. The bins are in the order the transform leaves them in.
 */
typedef struct {
    float re[FFT];
    float im[FFT];
} spectrum;

typedef struct response {
    struct response *next;
    int paths;
    size_t fade_length;
    /** The first BLOCK samples of each path. */
    float head[4][BLOCK];
    /** The rest. Piece p starts at sample (p + 1) * BLOCK. */
    size_t pieces;
    /** What a bin makes of itself. */
    spectrum *own;
    /** What it makes of its mirror bin. NULL when both sides are treated alike. */
    spectrum *mirrored;
} response;

/** A response that is being heard, and what its later pieces add to this block. */
typedef struct {
    response *response;
    float tail[2][BLOCK];
} voice;

struct eq_convolver {
    /** The past sound as spectra, newest first from `newest` on, and the same with every bin mirrored. */
    size_t capacity;
    size_t newest;
    spectrum *past;
    spectrum *past_mirrored;
    /** The last block and the one that is being filled. */
    float input[2][FFT];
    size_t filled;

    voice voices[2];
    int current;
    bool fading;
    size_t faded;
    /** False until the first sound: then there is nothing to fade from. */
    bool heard;
    float mix[2][BLOCK];
    spectrum sum;

    /** From the other threads to the audio thread, and back to be freed. */
    _Atomic(response *) waiting;
    _Atomic(response *) finished;

    /** One full turn for each stage of the transform, the longest last. */
    float cosine[FFT];
    float sine[FFT];
    int mirror_of[FFT];
};

// ── Transform ───────────────────────────────────────────────────────────

static void prepare_transform(eq_convolver *c) {
    for (int half = 1; half < FFT; half *= 2) {
        for (int k = 0; k < half; k++) {
            c->cosine[half + k] = (float)cos(M_PI * k / half);
            c->sine[half + k] = (float)sin(M_PI * k / half);
        }
    }
    int place_of[FFT];
    for (int k = 0; k < FFT; k++) {
        int place = 0;
        for (int bit = 1, k_bit = FFT / 2; bit < FFT; bit *= 2, k_bit /= 2) {
            if (k & k_bit) place |= bit;
        }
        place_of[k] = place;
    }
    for (int k = 0; k < FFT; k++) c->mirror_of[place_of[k]] = place_of[(FFT - k) % FFT];
}

/** Leaves the bins in bit-reversed order. */
static void forward(const eq_convolver *c, spectrum *x) {
    for (int half = FFT / 2; half >= 1; half /= 2) {
        const float *cosine = c->cosine + half;
        const float *sine = c->sine + half;
        for (int start = 0; start < FFT; start += 2 * half) {
            float *re = x->re + start;
            float *im = x->im + start;
            int k = 0;
            for (; k + 4 <= half; k += 4) {
                const f4 a_re = load4(re + k), a_im = load4(im + k);
                const f4 b_re = load4(re + half + k), b_im = load4(im + half + k);
                const f4 d_re = a_re - b_re, d_im = a_im - b_im;
                const f4 w_re = load4(cosine + k), w_im = load4(sine + k);
                store4(re + k, a_re + b_re);
                store4(im + k, a_im + b_im);
                store4(re + half + k, d_re * w_re + d_im * w_im);
                store4(im + half + k, d_im * w_re - d_re * w_im);
            }
            for (; k < half; k++) {
                const float d_re = re[k] - re[half + k], d_im = im[k] - im[half + k];
                re[k] += re[half + k];
                im[k] += im[half + k];
                re[half + k] = d_re * cosine[k] + d_im * sine[k];
                im[half + k] = d_im * cosine[k] - d_re * sine[k];
            }
        }
    }
}

/** Takes the bins as `forward` leaves them. The result is FFT times too loud. */
static void backward(const eq_convolver *c, spectrum *x) {
    for (int half = 1; half < FFT; half *= 2) {
        const float *cosine = c->cosine + half;
        const float *sine = c->sine + half;
        for (int start = 0; start < FFT; start += 2 * half) {
            float *re = x->re + start;
            float *im = x->im + start;
            int k = 0;
            for (; k + 4 <= half; k += 4) {
                const f4 w_re = load4(cosine + k), w_im = load4(sine + k);
                const f4 c_re = load4(re + half + k), c_im = load4(im + half + k);
                const f4 b_re = c_re * w_re - c_im * w_im, b_im = c_im * w_re + c_re * w_im;
                const f4 a_re = load4(re + k), a_im = load4(im + k);
                store4(re + k, a_re + b_re);
                store4(im + k, a_im + b_im);
                store4(re + half + k, a_re - b_re);
                store4(im + half + k, a_im - b_im);
            }
            for (; k < half; k++) {
                const float b_re = re[half + k] * cosine[k] - im[half + k] * sine[k];
                const float b_im = im[half + k] * cosine[k] + re[half + k] * sine[k];
                re[half + k] = re[k] - b_re;
                im[half + k] = im[k] - b_im;
                re[k] += b_re;
                im[k] += b_im;
            }
        }
    }
}

static void mirror(const eq_convolver *c, spectrum *to, const spectrum *from) {
    for (int k = 0; k < FFT; k++) {
        to->re[k] = from->re[c->mirror_of[k]];
        to->im[k] = -from->im[c->mirror_of[k]];
    }
}

static void add_product(spectrum *sum, const spectrum *x, const spectrum *h) {
    for (int k = 0; k < FFT; k += 4) {
        const f4 x_re = load4(x->re + k), x_im = load4(x->im + k);
        const f4 h_re = load4(h->re + k), h_im = load4(h->im + k);
        store4(sum->re + k, load4(sum->re + k) + x_re * h_re - x_im * h_im);
        store4(sum->im + k, load4(sum->im + k) + x_re * h_im + x_im * h_re);
    }
}

// ── Responses ───────────────────────────────────────────────────────────

static void free_responses(response *r) {
    while (r) {
        response *next = r->next;
        free(r->own);
        free(r->mirrored);
        free(r);
        r = next;
    }
}

/**
 * With z = left + i·right, a bin of the output is
 *   Z[k] · ((LL + RR) + i·(LR − RL)) / 2 + conj(Z[−k]) · ((LL − RR) + i·(LR + RL)) / 2
 * and the paths are real, so each factor is the transform of one complex signal.
 */
static void transform_piece(const eq_convolver *c, response *r, size_t piece, const float *paths[4], size_t length) {
    const size_t start = (piece + 1) * BLOCK;
    const size_t end = start + BLOCK < length ? start + BLOCK : length;
    const float scale = 0.5f / FFT;
    spectrum *own = &r->own[piece];
    for (size_t i = start; i < end; i++) {
        const float ll = paths[0][i], rr = paths[3][i];
        const float lr = paths[1] ? paths[1][i] : 0, rl = paths[2] ? paths[2][i] : 0;
        own->re[i - start] = (ll + rr) * scale;
        own->im[i - start] = (lr - rl) * scale;
        if (r->mirrored) {
            r->mirrored[piece].re[i - start] = (ll - rr) * scale;
            r->mirrored[piece].im[i - start] = (lr + rl) * scale;
        }
    }
    forward(c, own);
    if (r->mirrored) forward(c, &r->mirrored[piece]);
}

static response *make_response(const eq_convolver *c, const float *samples, int path_count, size_t length, size_t fade_length) {
    response *r = calloc(1, sizeof(response));
    if (!r) return NULL;
    r->paths = path_count;
    r->fade_length = fade_length > 0 ? fade_length : 1;
    if (path_count == 0) return r;

    const size_t most = (c->capacity + 1) * BLOCK;
    const size_t used = length < most ? length : most;
    for (int p = 0; p < path_count; p++) {
        memcpy(r->head[p], samples + p * length, (used < BLOCK ? used : BLOCK) * sizeof(float));
    }
    if (used <= BLOCK) return r;

    r->pieces = (used - 1) / BLOCK;
    r->own = calloc(r->pieces, sizeof(spectrum));
    if (path_count > 1) r->mirrored = calloc(r->pieces, sizeof(spectrum));
    if (!r->own || (path_count > 1 && !r->mirrored)) {
        free_responses(r);
        return NULL;
    }
    const float *paths[4] = {samples, NULL, NULL, samples + (path_count - 1) * length};
    if (path_count == 4) {
        paths[1] = samples + length;
        paths[2] = samples + 2 * length;
    }
    for (size_t piece = 0; piece < r->pieces; piece++) transform_piece(c, r, piece, paths, used);
    return r;
}

// ── Life ────────────────────────────────────────────────────────────────

eq_convolver *eq_convolver_create(size_t max_length) {
    eq_convolver *c = calloc(1, sizeof(eq_convolver));
    if (!c) return NULL;
    c->capacity = max_length > 2 * BLOCK ? (max_length - 1) / BLOCK : 1;
    c->past = calloc(c->capacity, sizeof(spectrum));
    c->past_mirrored = calloc(c->capacity, sizeof(spectrum));
    if (!c->past || !c->past_mirrored) {
        eq_convolver_destroy(c);
        return NULL;
    }
    atomic_init(&c->waiting, NULL);
    atomic_init(&c->finished, NULL);
    prepare_transform(c);
    return c;
}

void eq_convolver_destroy(eq_convolver *c) {
    if (!c) return;
    free_responses(atomic_exchange(&c->waiting, NULL));
    free_responses(atomic_exchange(&c->finished, NULL));
    free_responses(c->voices[0].response);
    free_responses(c->voices[1].response);
    free(c->past);
    free(c->past_mirrored);
    free(c);
}

bool eq_convolver_load(eq_convolver *c, const float *samples, int paths, size_t length, size_t fade_length) {
    if (paths != 0 && ((paths != 1 && paths != 2 && paths != 4) || !samples || length == 0)) return false;
    free_responses(atomic_exchange(&c->finished, NULL));
    response *r = make_response(c, samples, paths, length, fade_length);
    if (!r) return false;
    // What was still waiting is replaced before it was ever heard.
    free_responses(atomic_exchange(&c->waiting, r));
    return true;
}

// ── Audio thread ────────────────────────────────────────────────────────

/** Hand a response back to be freed: memory is never freed here. */
static void retire(eq_convolver *c, response *r) {
    if (!r) return;
    r->next = atomic_load(&c->finished);
    while (!atomic_compare_exchange_weak(&c->finished, &r->next, r)) {}
}

/** What the later pieces of a response add to the block that is being filled. */
static void update_tail(eq_convolver *c, voice *v) {
    const response *r = v->response;
    if (!r || !r->pieces) {
        memset(v->tail, 0, sizeof(v->tail));
        return;
    }
    memset(&c->sum, 0, sizeof(c->sum));
    for (size_t piece = 0, at = c->newest; piece < r->pieces; piece++) {
        add_product(&c->sum, &c->past[at], &r->own[piece]);
        if (r->mirrored) add_product(&c->sum, &c->past_mirrored[at], &r->mirrored[piece]);
        at = at + 1 < c->capacity ? at + 1 : 0;
    }
    backward(c, &c->sum);
    memcpy(v->tail[0], c->sum.re + BLOCK, sizeof(v->tail[0]));
    memcpy(v->tail[1], c->sum.im + BLOCK, sizeof(v->tail[1]));
}

static void take_waiting(eq_convolver *c) {
    if (c->fading || !atomic_load_explicit(&c->waiting, memory_order_relaxed)) return;
    response *r = atomic_exchange(&c->waiting, NULL);
    if (!r) return;
    voice *v = &c->voices[c->heard ? 1 - c->current : c->current];
    retire(c, v->response);
    v->response = r;
    update_tail(c, v);
    c->fading = c->heard;
    c->faded = 0;
}

static void finish_block(eq_convolver *c) {
    c->newest = c->newest ? c->newest - 1 : c->capacity - 1;
    spectrum *x = &c->past[c->newest];
    memcpy(x->re, c->input[0], sizeof(x->re));
    memcpy(x->im, c->input[1], sizeof(x->im));
    forward(c, x);
    mirror(c, &c->past_mirrored[c->newest], x);
    for (int side = 0; side < 2; side++) memcpy(c->input[side], c->input[side] + BLOCK, BLOCK * sizeof(float));
    c->filled = 0;
    update_tail(c, &c->voices[c->current]);
    if (c->fading) update_tail(c, &c->voices[1 - c->current]);
}

/** `out` += `in` through the first samples of a path. `in` has BLOCK − 1 past samples in front of it. */
static void add_head(float *out, const float *in, const float head[BLOCK], size_t frames) {
    size_t n = 0;
    for (; n + 16 <= frames; n += 16) {
        f4 a = load4(out + n), b = load4(out + n + 4), c = load4(out + n + 8), d = load4(out + n + 12);
        const float *x = in + n;
        for (int k = 0; k < BLOCK; k++) {
            const float h = head[k];
            a += h * load4(x - k);
            b += h * load4(x - k + 4);
            c += h * load4(x - k + 8);
            d += h * load4(x - k + 12);
        }
        store4(out + n, a);
        store4(out + n + 4, b);
        store4(out + n + 8, c);
        store4(out + n + 12, d);
    }
    for (; n < frames; n++) {
        float sum = out[n];
        for (int k = 0; k < BLOCK; k++) sum += head[k] * in[(ptrdiff_t)n - k];
        out[n] = sum;
    }
}

/** What a voice makes of the next `frames` samples of the block. */
static void play(const eq_convolver *c, const voice *v, float *out[2], size_t frames) {
    const response *r = v->response;
    const float *in[2] = {c->input[0] + BLOCK + c->filled, c->input[1] + BLOCK + c->filled};
    for (int side = 0; side < 2; side++) {
        if (!r || r->paths == 0) {
            memcpy(out[side], in[side], frames * sizeof(float));
            continue;
        }
        memcpy(out[side], v->tail[side] + c->filled, frames * sizeof(float));
        if (r->paths == 4) {
            add_head(out[side], in[0], r->head[side], frames);
            add_head(out[side], in[1], r->head[2 + side], frames);
        } else {
            add_head(out[side], in[side], r->head[r->paths == 2 ? side : 0], frames);
        }
    }
}

static void fade(eq_convolver *c, float *out[2], size_t frames) {
    const voice *next = &c->voices[1 - c->current];
    const size_t length = next->response->fade_length;
    float *mix[2] = {c->mix[0], c->mix[1]};
    play(c, next, mix, frames);
    for (size_t n = 0; n < frames; n++) {
        const size_t at = c->faded + n + 1;
        const float share = at < length ? (float)at / (float)length : 1;
        out[0][n] += share * (mix[0][n] - out[0][n]);
        out[1][n] += share * (mix[1][n] - out[1][n]);
    }
    c->faded += frames;
    if (c->faded < length) return;
    retire(c, c->voices[c->current].response);
    c->voices[c->current].response = NULL;
    c->current = 1 - c->current;
    c->fading = false;
}

void eq_convolver_process(eq_convolver *c, float *left, float *right, size_t frames) {
    float unused[BLOCK];
    while (frames > 0) {
        take_waiting(c);
        c->heard = true;
        const size_t space = BLOCK - c->filled;
        const size_t n = frames < space ? frames : space;
        memcpy(c->input[0] + BLOCK + c->filled, left, n * sizeof(float));
        memcpy(c->input[1] + BLOCK + c->filled, right ? right : left, n * sizeof(float));
        float *out[2] = {left, right ? right : unused};
        play(c, &c->voices[c->current], out, n);
        if (c->fading) fade(c, out, n);
        c->filled += n;
        if (c->filled == BLOCK) finish_block(c);
        left += n;
        if (right) right += n;
        frames -= n;
    }
}
