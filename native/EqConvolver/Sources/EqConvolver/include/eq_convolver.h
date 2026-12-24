/**
 * Plays stereo sound through an impulse response, without any delay.
 *
 * The first samples of the response are applied directly, the rest in the
 * frequency domain. A new response is faded in. Both see the same past sound,
 * so nothing has to build up and the fade is exact.
 */

#ifndef EQ_CONVOLVER_H
#define EQ_CONVOLVER_H

#include <stdbool.h>
#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct eq_convolver eq_convolver;

/** `max_length`: the longest response it can play, in samples. Longer ones are cut. */
eq_convolver *eq_convolver_create(size_t max_length);
void eq_convolver_destroy(eq_convolver *convolver);

/**
 * Change the response, from any thread but the audio thread. `samples` holds
 * the paths one after another, each `length` long:
 *   0 paths: the sound is not changed
 *   1 path:  the same response for both sides
 *   2 paths: left, right
 *   4 paths: left to left, left to right, right to left, right to right
 * The change takes `fade_length` samples. If another one comes before this one
 * had its turn, only the later one is played. False if nothing was changed.
 */
bool eq_convolver_load(eq_convolver *convolver, const float *samples, int paths, size_t length, size_t fade_length);

/**
 * Process in place, on the audio thread. Never waits and never allocates.
 * `right` may be NULL for mono: the sound is then taken to be on both sides,
 * and the left one is returned.
 */
void eq_convolver_process(eq_convolver *convolver, float *left, float *right, size_t frames);

#ifdef __cplusplus
}
#endif

#endif
