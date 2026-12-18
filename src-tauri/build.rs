fn main() {
    // 仅在明确指定快照的发行构建内嵌离线歌词，不自动收录开发机的库。
    println!("cargo:rustc-check-cfg=cfg(bundled_songs)");
    println!("cargo:rerun-if-env-changed=STAGEPLAYER_SONGS_PATH");
    if let Some(src) = std::env::var_os("STAGEPLAYER_SONGS_PATH") {
        let path = std::fs::canonicalize(src).expect("找不到指定的离线诗歌库");
        println!("cargo:rerun-if-changed={}", path.display());
        println!("cargo:rustc-env=STAGEPLAYER_SONGS_PATH={}", path.display());
        println!("cargo:rustc-cfg=bundled_songs");
    }
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
        && std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc")
    {
        // 延迟加载 directml.dll：旧版 Win10 或仅原地替换单个 exe 时，未用 AI 分离绝不因缺 DirectML 弹窗退出。
        println!("cargo:rustc-link-arg=/DELAYLOAD:directml.dll");
        println!("cargo:rustc-link-lib=delayimp");
    }
    tauri_build::build()
}
