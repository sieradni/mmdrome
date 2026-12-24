#if __APPLE__

#import "EqConvolverUnit.h"

#import <AudioToolbox/AUAudioUnitImplementation.h>

#import "eq_convolver.h"

/** The longest response JavaScript makes (LONGEST_SECONDS in eqCompile.ts). The memory is reserved before it comes. */
static const double kLongestSeconds = 2.5;
static const double kFadeSeconds = 0.03;

/** All that the audio thread touches. It lives as long as the unit. */
typedef struct {
    eq_convolver *convolver;
    /** For a host that brings no memory of its own. */
    float *memory[2];
    AUAudioFrameCount maxFrames;
} RenderState;

static void clearState(RenderState *state) {
    eq_convolver_destroy(state->convolver);
    free(state->memory[0]);
    free(state->memory[1]);
    *state = (RenderState){0};
}

@implementation EqConvolverUnit {
    AUAudioUnitBus *_input;
    AUAudioUnitBus *_output;
    AUAudioUnitBusArray *_inputs;
    AUAudioUnitBusArray *_outputs;
    RenderState *_state;
    /** Kept for the next start of the engine, which makes a new convolver. */
    NSData *_samples;
    NSInteger _paths;
}

+ (AVAudioUnit *)makeNode {
    const AudioComponentDescription description = {
        .componentType = kAudioUnitType_Effect,
        .componentSubType = 'eqcv',
        .componentManufacturer = 'Mmdr',
    };
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        [AUAudioUnit registerSubclass:EqConvolverUnit.class
               asComponentDescription:description
                                 name:@"mmdrome: Equalizer"
                              version:1];
    });
    // AVFoundation raises an exception for a unit it cannot make. The app then plays without one.
    @try {
        AVAudioUnitEffect *node = [[AVAudioUnitEffect alloc] initWithAudioComponentDescription:description];
        return [node.AUAudioUnit isKindOfClass:EqConvolverUnit.class] ? node : nil;
    } @catch (NSException *exception) {
        return nil;
    }
}

- (instancetype)initWithComponentDescription:(AudioComponentDescription)description
                                     options:(AudioComponentInstantiationOptions)options
                                       error:(NSError **)error {
    self = [super initWithComponentDescription:description options:options error:error];
    if (!self) return nil;
    AVAudioFormat *format = [[AVAudioFormat alloc] initStandardFormatWithSampleRate:48000 channels:2];
    _input = [[AUAudioUnitBus alloc] initWithFormat:format error:error];
    _output = [[AUAudioUnitBus alloc] initWithFormat:format error:error];
    _state = calloc(1, sizeof(RenderState));
    if (!_input || !_output || !_state) return nil;
    _inputs = [[AUAudioUnitBusArray alloc] initWithAudioUnit:self busType:AUAudioUnitBusTypeInput busses:@[ _input ]];
    _outputs = [[AUAudioUnitBusArray alloc] initWithAudioUnit:self busType:AUAudioUnitBusTypeOutput busses:@[ _output ]];
    self.maximumFramesToRender = 4096;
    return self;
}

- (void)dealloc {
    if (!_state) return;
    clearState(_state);
    free(_state);
}

- (AUAudioUnitBusArray *)inputBusses {
    return _inputs;
}

- (AUAudioUnitBusArray *)outputBusses {
    return _outputs;
}

- (NSArray<NSNumber *> *)channelCapabilities {
    return @[ @1, @1, @2, @2 ];
}

- (BOOL)loadResponse:(NSData *)samples paths:(NSInteger)paths {
    const BOOL layout = paths == 0 || paths == 1 || paths == 2 || paths == 4;
    const NSUInteger bytes = (NSUInteger)paths * sizeof(float);
    if (!layout || (paths > 0 && (samples.length == 0 || samples.length % bytes != 0))) return NO;
    @synchronized(self) {
        if (paths == _paths && [_samples isEqualToData:samples]) return YES;
        _samples = [samples copy];
        _paths = paths;
        return !_state->convolver || [self loadIntoConvolver];
    }
}

- (BOOL)loadIntoConvolver {
    const size_t length = _paths ? _samples.length / sizeof(float) / (size_t)_paths : 0;
    const size_t fade = (size_t)(_output.format.sampleRate * kFadeSeconds);
    return eq_convolver_load(_state->convolver, _samples.bytes, (int)_paths, length, fade);
}

- (BOOL)allocateRenderResourcesAndReturnError:(NSError **)error {
    if (![super allocateRenderResourcesAndReturnError:error]) return NO;
    AVAudioFormat *format = _output.format;
    BOOL ready = format.sampleRate == _input.format.sampleRate && format.channelCount == _input.format.channelCount &&
                 format.channelCount <= 2 && format.commonFormat == AVAudioPCMFormatFloat32 &&
                 (format.channelCount == 1 || !format.interleaved);
    if (ready) {
        @synchronized(self) {
            clearState(_state);
            _state->maxFrames = self.maximumFramesToRender;
            _state->convolver = eq_convolver_create((size_t)(format.sampleRate * kLongestSeconds));
            _state->memory[0] = calloc(_state->maxFrames, sizeof(float));
            _state->memory[1] = calloc(_state->maxFrames, sizeof(float));
            ready = _state->convolver && _state->memory[0] && _state->memory[1] && [self loadIntoConvolver];
        }
    }
    if (ready) return YES;
    if (error) *error = [NSError errorWithDomain:NSOSStatusErrorDomain code:kAudioUnitErr_FormatNotSupported userInfo:nil];
    [self setRenderResourcesAllocated:NO];
    return NO;
}

- (AUInternalRenderBlock)internalRenderBlock {
    // Only this pointer may be captured: the audio thread must not touch an object.
    RenderState *state = _state;
    return ^AUAudioUnitStatus(AudioUnitRenderActionFlags *actionFlags, const AudioTimeStamp *timestamp,
                              AUAudioFrameCount frameCount, NSInteger outputBusNumber, AudioBufferList *outputData,
                              const AURenderEvent *realtimeEventListHead,
                              AURenderPullInputBlock __unsafe_unretained pullInputBlock) {
        if (!pullInputBlock) return kAudioUnitErr_NoConnection;
        if (!state->convolver) return kAudioUnitErr_Uninitialized;
        if (frameCount > state->maxFrames) return kAudioUnitErr_TooManyFramesToProcess;
        const UInt32 sides = outputData->mNumberBuffers;
        if (sides < 1 || sides > 2) return kAudioUnitErr_FormatNotSupported;

        float *target[2] = {NULL, NULL};
        for (UInt32 side = 0; side < sides; side++) {
            AudioBuffer *buffer = &outputData->mBuffers[side];
            target[side] = buffer->mData ? buffer->mData : state->memory[side];
            buffer->mData = target[side];
            buffer->mDataByteSize = frameCount * sizeof(float);
        }
        AudioUnitRenderActionFlags flags = 0;
        const AUAudioUnitStatus status = pullInputBlock(&flags, timestamp, frameCount, 0, outputData);
        if (status != noErr) return status;
        for (UInt32 side = 0; side < sides; side++) {
            // The input may come in memory of its own.
            AudioBuffer *buffer = &outputData->mBuffers[side];
            if (buffer->mData == target[side]) continue;
            memcpy(target[side], buffer->mData, frameCount * sizeof(float));
            buffer->mData = target[side];
        }
        eq_convolver_process(state->convolver, target[0], target[1], frameCount);
        return noErr;
    };
}

@end

#endif
