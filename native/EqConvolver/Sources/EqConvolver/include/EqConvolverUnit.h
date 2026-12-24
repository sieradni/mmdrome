/** The convolver as an audio unit, for an AVAudioEngine. */

#ifndef EQ_CONVOLVER_UNIT_H
#define EQ_CONVOLVER_UNIT_H

#if __APPLE__

#import <AVFoundation/AVFoundation.h>
#import <AudioToolbox/AudioToolbox.h>

NS_ASSUME_NONNULL_BEGIN

@interface EqConvolverUnit : AUAudioUnit

/** A node with this unit in it, or nil when the system cannot make one. */
+ (nullable AVAudioUnit *)makeNode;

/**
 * What it plays from now on, for the sample rate the node is connected with.
 * The paths follow each other as 32-bit floats, in the order `eq_convolver_load`
 * takes them. With 0 paths the sound is not changed. False if that is no
 * response it can play: then nothing changes.
 */
- (BOOL)loadResponse:(NSData *)samples paths:(NSInteger)paths NS_SWIFT_NAME(load(response:paths:));

@end

NS_ASSUME_NONNULL_END

#endif
#endif
