fn main() {
    println!("cargo:rerun-if-env-changed=EC_LYRICS_GOOGLE_DESKTOP_CLIENT_ID");
    println!("cargo:rerun-if-env-changed=EC_LYRICS_GOOGLE_DESKTOP_CLIENT_SECRET");
    tauri_build::build()
}
