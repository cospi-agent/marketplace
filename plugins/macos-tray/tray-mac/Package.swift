// swift-tools-version:5.9
// TrayBar —— macos-tray 插件的原生菜单栏 helper。
// 源码分发,不预编译、不入库二进制:用户在本机 `swift build -c release` 自行构建。
// 构建:cd plugins/macos-tray/tray-mac && swift build -c release
// 运行:由 daemon 侧插件按 config.helper_cmd 拉起(缺省 .build/release/TrayBar)。
import PackageDescription

let package = Package(
    name: "TrayBar",
    platforms: [.macOS(.v13)],
    targets: [
        .executableTarget(
            name: "TrayBar",
            path: "Sources/TrayBar"
        )
    ]
)
