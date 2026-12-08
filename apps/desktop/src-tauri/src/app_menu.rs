use tauri::{
    menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem, Submenu, HELP_SUBMENU_ID},
    AppHandle, Emitter,
};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
use tauri_plugin_opener::OpenerExt;

const OPEN_SETTINGS: &str = "open-settings";
const LINKS: [(&str, &str, &str); 6] = [
    (
        "help-guide",
        "Dezoomify Help",
        "https://dezoomify.ophir.dev/help/",
    ),
    (
        "help-faq",
        "Frequently asked questions",
        "https://dezoomify.ophir.dev/help/troubleshooting.html",
    ),
    (
        "help-source",
        "Source code (GPL)",
        "https://github.com/dezoomify/dezoomify",
    ),
    (
        "help-donate",
        "Donate",
        "https://github.com/sponsors/lovasoa/",
    ),
    (
        "help-privacy",
        "Privacy",
        "https://dezoomify.ophir.dev/privacy.html",
    ),
    (
        "help-terms",
        "Terms",
        "https://dezoomify.ophir.dev/terms.html",
    ),
];

pub fn setup(app: &tauri::App) -> tauri::Result<()> {
    let menu = Menu::default(app.handle())?;
    let open = MenuItem::with_id(
        app,
        crate::source_open::OPEN_SOURCE,
        "Open…",
        true,
        Some("CmdOrCtrl+O"),
    )?;
    let settings = MenuItem::with_id(
        app,
        OPEN_SETTINGS,
        "Settings…",
        true,
        Some("CmdOrCtrl+Comma"),
    )?;
    let file = if let Some(file) = find_submenu(&menu, "File")? {
        file.insert(&open, 0)?;
        file
    } else {
        let file = Submenu::with_items(
            app,
            "File",
            true,
            &[
                &open,
                &PredefinedMenuItem::separator(app)?,
                &PredefinedMenuItem::quit(app, None)?,
            ],
        )?;
        menu.insert(&file, 0)?;
        file
    };
    if cfg!(target_os = "macos") {
        if let Some(application) = find_submenu(&menu, &app.package_info().name)? {
            application.insert(&settings, 2)?;
            application.insert(&PredefinedMenuItem::separator(app)?, 3)?;
        }
    } else {
        file.insert(&settings, 1)?;
    }

    append_help_links(app, &menu)?;
    crate::updater::append_menu(app, &menu)?;
    app.set_menu(menu)?;
    Ok(())
}

fn find_submenu(
    menu: &Menu<tauri::Wry>,
    title: &str,
) -> tauri::Result<Option<Submenu<tauri::Wry>>> {
    Ok(menu.items()?.into_iter().find_map(|item| {
        item.as_submenu()
            .filter(|submenu| submenu.text().ok().as_deref() == Some(title))
            .cloned()
    }))
}

fn append_help_links(app: &tauri::App, menu: &Menu<tauri::Wry>) -> tauri::Result<()> {
    let Some(help) = menu
        .get(HELP_SUBMENU_ID)
        .and_then(|item| item.as_submenu().cloned())
    else {
        return Ok(());
    };
    for (index, (id, label, _)) in LINKS.iter().enumerate() {
        help.insert(
            &MenuItem::with_id(app, *id, *label, true, None::<&str>)?,
            index,
        )?;
    }
    help.insert(&PredefinedMenuItem::separator(app)?, LINKS.len())?;
    Ok(())
}

pub fn on_menu_event(app: &AppHandle, event: MenuEvent) {
    let id = event.id().as_ref();
    if id == crate::source_open::OPEN_SOURCE {
        crate::source_open::show_picker(app);
    } else if id == OPEN_SETTINGS {
        if let Err(error) = app.emit_to("main", crate::settings::CHANNEL_OPEN_SETTINGS, ()) {
            eprintln!("Could not open settings: {error}");
        }
    } else if let Some((_, label, url)) = LINKS.iter().find(|(link, _, _)| *link == id) {
        open_link(app, label, url);
    } else {
        crate::updater::on_menu_event(app, event);
    }
}

fn open_link(app: &AppHandle, label: &str, url: &str) {
    if let Err(error) = app.opener().open_url(url, None::<&str>) {
        app.dialog()
            .message(format!("Could not open {url}: {error}"))
            .title(label)
            .kind(MessageDialogKind::Error)
            .show(|_| {});
    }
}
