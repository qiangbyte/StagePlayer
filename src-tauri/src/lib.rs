mod audio;
mod audio_decode;
mod audio_pack;
mod llm;
mod dialog;
mod dictation_polish;
mod fileio;
mod karaoke;
mod lan_sync;
mod logger;
mod lyric_follow;
mod ebook;
mod ocr;
mod score_search;
mod score_library;
mod media_server;
mod output;
mod remote;
mod pect;
mod pptx;
mod pptx_export;
mod show_pack;
mod song_bible_db;
mod spl;
mod stem;
mod store;
mod sysvol;
mod transcribe;
mod updater;
mod video_compat;
mod wave;

use tauri::{Emitter, Manager, PhysicalPosition, PhysicalSize};

/// 按当前主屏可用工作区自适应窗口尺寸：先设定舒适的还原尺寸（工作区 ~88%），再自动最大化，
/// 彻底告别固定 1240×680 扁平比例，适配 768p / 1080p / 2K / 4K 各类屏幕且不遮挡任务栏。
fn adapt_main_window_to_screen(win: &tauri::WebviewWindow) {
    let mon = win
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| win.primary_monitor().ok().flatten())
        .or_else(|| win.available_monitors().ok().and_then(|v| v.into_iter().next()));
    let Some(mon) = mon else {
        let _ = win.maximize();
        return;
    };
    let wa = mon.work_area();
    let scale = mon.scale_factor().max(1.0);
    let max_w = (1760.0 * scale).round() as u32;
    let max_h = (1080.0 * scale).round() as u32;
    let min_w = (960.0 * scale).round() as u32;
    let min_h = (620.0 * scale).round() as u32;

    let w = ((wa.size.width as f64 * 0.88).round() as u32)
        .min(max_w)
        .min(wa.size.width)
        .max(min_w.min(wa.size.width));
    let h = ((wa.size.height as f64 * 0.88).round() as u32)
        .min(max_h)
        .min(wa.size.height)
        .max(min_h.min(wa.size.height));
    let x = wa.position.x + ((wa.size.width.saturating_sub(w)) / 2) as i32;
    let y = wa.position.y + ((wa.size.height.saturating_sub(h)) / 2) as i32;

    let _ = win.set_size(PhysicalSize::new(w, h));
    let _ = win.set_position(PhysicalPosition::new(x, y));
    let _ = win.maximize();
}

/// 若主窗口完全落在所有显示器之外，拉回主显示器居中。
fn ensure_main_on_screen(win: &tauri::WebviewWindow) {
    if win.is_minimized().unwrap_or(false) {
        return;
    }
    let Ok(pos) = win.outer_position() else {
        return;
    };
    let Ok(size) = win.outer_size() else {
        return;
    };
    let monitors = win.available_monitors().unwrap_or_default();
    if monitors.is_empty() {
        return;
    }
    let on_any = monitors.iter().any(|m| {
        let mp = m.position();
        let ms = m.size();
        let left = mp.x;
        let top = mp.y;
        let right = mp.x + ms.width as i32;
        let bottom = mp.y + ms.height as i32;
        // 窗口至少有一部分与显示器相交
        pos.x < right
            && pos.x + size.width as i32 > left
            && pos.y < bottom
            && pos.y + size.height as i32 > top
    });
    if on_any {
        return;
    }
    let mon = win
        .primary_monitor()
        .ok()
        .flatten()
        .or_else(|| monitors.into_iter().next());
    let Some(mon) = mon else {
        return;
    };
    let mp = mon.position();
    let ms = mon.size();
    let w = size.width.min(ms.width).max(800);
    let h = size.height.min(ms.height).max(600);
    let x = mp.x + ((ms.width.saturating_sub(w)) / 2) as i32;
    let y = mp.y + ((ms.height.saturating_sub(h)) / 2) as i32;
    let _ = win.set_size(PhysicalSize::new(w, h));
    let _ = win.set_position(PhysicalPosition::new(x, y));
}

pub fn run() {
    // 原地更新助手模式：在 Tauri 与 single-instance 插件初始化之前直接执行替换并退出
    if updater::maybe_run_update_helper() {
        return;
    }

    tauri::Builder::default()
        // 必须最先注册：第二个实例在这里就退出，并把主窗口唤到前台
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.unminimize();
                let _ = win.show();
                ensure_main_on_screen(&win);
                let _ = win.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(fileio::ApprovedSavePaths::default())
        .manage(stem::StemLock(std::sync::atomic::AtomicBool::new(false)))
        .manage(stem::StemCancel(std::sync::atomic::AtomicBool::new(false)))
        .manage(lyric_follow::LyricFollowHandle::new())
        .manage(transcribe::TranscribeState::default())
        .manage(llm::SummaryState::default())
        .manage(remote::RemoteState::new())
        .manage(lan_sync::LanSyncState::new())
        .manage(karaoke::KaraokeState(std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false))))
        .setup(|app| {
            logger::init(app.handle());
            app.manage(audio::AudioHandle::new(app.handle().clone()));
            app.manage(spl::SplHandle::new(app.handle().clone()));
            stem::init_progress_bridge(app.handle().clone());
            lyric_follow::init_bridge(app.handle().clone());
            // Windows 标题栏跟随深色主题，与界面一致
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.set_theme(Some(tauri::Theme::Dark));
                let _ = win.set_background_color(Some(tauri::window::Color(0x1b, 0x1b, 0x1f, 0xff)));
                // 按当前屏幕工作区自适应尺寸并最大化（退出最大化后也保持舒适的 88% 宽高比例）
                adapt_main_window_to_screen(&win);
                let _ = win.show();
                let _ = win.set_focus();
            }
            Ok(())
        })
        .on_window_event(|win, ev| {
            if win.label() != "main" {
                return;
            }
            match ev {
                // 主窗口退出前先让前端保存数据；大屏打开时由前端额外确认。
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    if output::should_intercept_close() {
                        api.prevent_close();
                        let has_output = win.app_handle().get_webview_window("output").is_some();
                        let _ = win.emit("main:close-requested", has_output);
                    } else {
                        // 双击关闭作为前端卡死时的紧急退出方式。
                        output::destroy_output(win.app_handle());
                    }
                }
                // 关主窗口 = 退出程序：输出窗口一起关掉，不能留在扩展屏上
                tauri::WindowEvent::Destroyed => output::destroy_output(win.app_handle()),
                _ => {}
            }
        })
        .invoke_handler(tauri::generate_handler![
            dialog::pick_files,
            fileio::pick_save_path,
            fileio::copy_file,
            fileio::import_media,
            fileio::service_file_digest,
            fileio::media_library_dir,
            fileio::bg_assets_dir,
            fileio::list_media_files,
            fileio::media_library_stats,
            fileio::media_library_cleanup,
            fileio::make_image_thumb,
            fileio::make_video_thumb,
            fileio::existing_files,
            fileio::write_text_file,
            fileio::read_show_file,
            store::store_load,
            store::store_save,
            store::store_backup,
            store::store_dir,
            media_server::media_url,
            media_server::media_warm,
            video_compat::ensure_playable_video,
            video_compat::ffmpeg_available,
            store::transcribe_read_text,
            store::transcribe_write_text,
            store::transcribe_delete_text,
            store::transcribe_search_text,
            karaoke::vocal_cancel_export,
            karaoke::karaoke_cancel,
            pptx::parse_pptx,
            pptx::ensure_pptx,
            pptx_export::export_lyrics_pptx,
            pptx_export::generate_lyrics_pptx_local,
            song_bible_db::songdb_status,
            song_bible_db::songdb_authors,
            song_bible_db::songdb_search,
            song_bible_db::songdb_get,
            song_bible_db::songdb_set_file,
            song_bible_db::bible_list_versions,
            song_bible_db::bible_load_version,
            song_bible_db::bible_import_db_files,
            pect::import_pect,
            output::open_output_window,
            output::output_window_is_open,
            output::set_output_fullscreen,
            output::close_output_window,
            output::set_output_always_on_top,
            output::list_monitors,
            output::place_output_on_monitor,
            output::close_request_handled,
            output::quit_app,
            audio_pack::audio_pack_export,
            audio_pack::audio_pack_import,
            show_pack::show_pack_export,
            show_pack::show_pack_import,
            audio::list_audio_output_devices,
            audio::audio_play,
            audio::audio_pause,
            audio::audio_resume,
            audio::audio_stop,
            audio::audio_set_volume,
            audio::audio_seek,
            audio::audio_state,
            sysvol::system_volume_get,
            sysvol::system_volume_set,
            audio::audio_set_vocal_cancel,
            wave::audio_wave,
            stem::stem_get_instrumental,
            stem::stem_ensure_instrumental,
            stem::stem_job_status,
            stem::stem_cancel,
            spl::spl_list_inputs,
            spl::spl_start,
            spl::spl_stop,
            spl::spl_set_params,
            spl::spl_get_snapshot,
            lyric_follow::lyric_asr_status,
            lyric_follow::lyric_asr_ensure_model,
            lyric_follow::lyric_follow_start,
            lyric_follow::lyric_follow_stop,
            lyric_follow::lyric_follow_sync,
            lyric_follow::dictation_start,
            lyric_follow::dictation_stop,
            dictation_polish::dictation_refine_status,
            dictation_polish::dictation_ensure_refine_model,
            dictation_polish::dictation_polish_text,
            transcribe::transcribe_file,
            transcribe::transcribe_cancel,
            remote::remote_start,
            remote::remote_stop,
            remote::remote_status,
            remote::remote_publish_preview,
            remote::remote_register_thumb_files,
            remote::remote_register_thumb_data,
            ocr::ocr_status,
            ocr::ocr_image,
            ocr::ocr_image_lines,
            score_search::search_song_scores,
            score_library::score_library_status,
            score_search::score_fetch_png_base64,
            score_search::score_save_image,
            score_search::score_image_to_lyrics,
            score_search::score_image_to_lyrics_ai,
            ebook::extract_doc_text,
            llm::ai_settings_get,
            llm::ai_settings_set,
            llm::ai_local_probe,
            llm::ai_summarize,
            llm::ai_refine,
            llm::ai_cancel,
            llm::ai_score_lyrics,
            llm::ai_recall_lyrics,
            llm::ai_generate_bg_image,
            updater::updater_get_config,
            updater::updater_save_config,
            updater::updater_check,
            updater::updater_download_and_apply,
            lan_sync::lan_sync_start_master,
            lan_sync::lan_sync_stop_master,
            lan_sync::lan_sync_status,
            lan_sync::lan_sync_broadcast,
            lan_sync::lan_sync_register_media,
            lan_sync::lan_sync_stage_pack,
            lan_sync::lan_sync_discover,
            lan_sync::lan_sync_pull_pack,
            lan_sync::lan_sync_temp_pack_path,
            logger::app_log,
            logger::app_log_dir,
            logger::app_open_log_dir
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
