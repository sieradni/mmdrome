// swift-tools-version: 5.9
import PackageDescription

// The equalizer of the iOS engine: a convolver in C and the audio unit around
// it. It has no Capacitor dependency, so `swift test` runs it on a Mac, and the
// C part on Linux too.
let package = Package(
    name: "EqConvolver",
    platforms: [.iOS(.v15), .macOS(.v13)],
    products: [.library(name: "EqConvolver", targets: ["EqConvolver"])],
    targets: [
        .target(name: "EqConvolver"),
        .testTarget(name: "EqConvolverTests", dependencies: ["EqConvolver"])
    ])
