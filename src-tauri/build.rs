fn main() {
    // [classroom-camera-edition] 内存清理子进程（memreduct）需要 VS2022 C++ 工具链，
    // 与教室展台功能无关，默认跳过；如需恢复用 --features memreduct_sidecar 打开。
    #[cfg(all(target_os = "windows", feature = "memreduct_sidecar"))]
    memreduct_build_sidecar();

    #[cfg(target_os = "windows")]
    ensure_profile_dirs();

    tauri_build::build()
}

/// 修复 tauri-build 在 Windows GNU 工具链下的 `os error 3`：
/// tauri-build 会去读 `<target>/<profile>/build/build` 目录（用于定位资源/WebView2 相关文件），
/// 该目录在独立 target 目录 + GNU 工具链下不会被创建，导致构建脚本直接失败。
/// 顺带把构建产物里的 WebView2Loader.dll 复制到 `<target>/<profile>/`，方便分发。
#[cfg(target_os = "windows")]
fn ensure_profile_dirs() {
    let Ok(out_dir) = std::env::var("OUT_DIR") else { return };
    let mut profile_dir = std::path::PathBuf::from(&out_dir);
    // OUT_DIR = <target>/<profile>/build/<pkg>/<hash>/out  → 上溯 4 级到 <target>/<profile>
    for _ in 0..4 {
        if let Some(parent) = profile_dir.parent() {
            profile_dir = parent.to_path_buf();
        }
    }
    let build_root = profile_dir.join("build");
    let _ = std::fs::create_dir_all(build_root.join("build"));
    // 兼容旧版 cargo 的 build/<pkg>-<hash>/out 布局
    if let Some(target_dir) = profile_dir.parent() {
        let _ = std::fs::create_dir_all(target_dir.join("build").join("build"));
    }

    // 复制 WebView2Loader.dll（若存在）到 exe 同级的 profile 目录，便于直接分发
    if let Ok(entries) = std::fs::read_dir(&build_root) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if !name.starts_with("webview2-com-sys") {
                continue;
            }
            let mut candidates: Vec<std::path::PathBuf> = Vec::new();
            for sub in [
                entry.path().join("out"),
                entry.path().join("out").join("x64"),
            ] {
                candidates.push(sub.join("WebView2Loader.dll"));
            }
            // 新版 cargo：build/<pkg>/<hash>/out/{,x64}/
            if let Ok(hash_dirs) = std::fs::read_dir(entry.path()) {
                for hash_dir in hash_dirs.flatten() {
                    candidates.push(hash_dir.path().join("out").join("WebView2Loader.dll"));
                    candidates.push(hash_dir.path().join("out").join("x64").join("WebView2Loader.dll"));
                }
            }
            for candidate in candidates {
                if candidate.exists() {
                    let _ = std::fs::copy(&candidate, profile_dir.join("WebView2Loader.dll"));
                    break;
                }
            }
        }
    }
}

#[cfg(all(target_os = "windows", feature = "memreduct_sidecar"))]
fn memreduct_build_sidecar() {
    let manifest_dir_str = std::env::var("CARGO_MANIFEST_DIR").unwrap();
    let manifest_dir = std::path::Path::new(&manifest_dir_str);
    let bin_dir = manifest_dir.join("../memreduct/bin/64");
    let memreduct_exe = bin_dir.join("memreduct-viewstage.exe");

    if !memreduct_exe.exists() {
        println!("cargo:warning=memreduct-viewstage.exe not found — building C++ project...");

        let ps1 = manifest_dir.join("../memreduct/dev-memreduct.ps1");
        let status = std::process::Command::new("powershell")
            .args([
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                &ps1.display().to_string(),
            ])
            .status();

        match status {
            Ok(s) if s.success() => {
                if memreduct_exe.exists() {
                    println!("cargo:warning=memreduct-viewstage.exe built successfully");
                } else {
                    println!("cargo:warning=dev-memreduct.ps1 exited OK but binary still missing");
                }
            }
            Ok(_) => {
                println!("cargo:warning=dev-memreduct.ps1 failed (exit code non-zero)");
                println!("cargo:warning=Run memreduct\\dev-memreduct.ps1 manually before cargo tauri build");
            }
            Err(e) => {
                println!("cargo:warning=could not launch powershell: {e}");
                println!("cargo:warning=Run memreduct\\dev-memreduct.ps1 manually before cargo tauri build");
            }
        }
    }

    if memreduct_exe.exists() {
        let target = std::env::var("TARGET").unwrap_or_default();
        if !target.is_empty() {
            let suffixed = bin_dir.join(format!("memreduct-viewstage-{target}.exe"));
            if !suffixed.exists() {
                println!("cargo:warning=creating sidecar: {}", suffixed.display());
                let _ = std::fs::copy(&memreduct_exe, &suffixed);
            }
        }
    }
}
