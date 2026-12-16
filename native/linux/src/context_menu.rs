use serde::{Deserialize, Serialize};
use std::{
    cell::{Cell, RefCell},
    collections::{HashMap, HashSet},
    rc::Rc,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Once,
    },
};
use tauri::{AppHandle, Manager};

pub const CONTEXT_MENU_SHOW_PATH: &str = "/__clanky_context_menu/show";
pub const MAX_CONTEXT_MENU_BODY_BYTES: usize = 65_536;

static MENU_CSS_ONCE: Once = Once::new();
static CONTEXT_MENU_IN_FLIGHT: AtomicBool = AtomicBool::new(false);

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NativeContextMenuItem {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub system_image: Option<String>,
    #[serde(default)]
    pub group: Option<String>,
    #[serde(default)]
    pub group_label: Option<String>,
    #[serde(default)]
    pub disabled: bool,
    #[serde(default)]
    pub destructive: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ContextMenuSection<'a> {
    pub label: Option<&'a str>,
    pub items: Vec<&'a NativeContextMenuItem>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NativeContextMenuRequest {
    pub version: u32,
    pub x: f64,
    pub y: f64,
    #[serde(default)]
    pub aria_label: Option<String>,
    pub items: Vec<NativeContextMenuItem>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeContextMenuResponse {
    pub selected_id: Option<String>,
}

pub fn validate_request(request: &NativeContextMenuRequest) -> bool {
    if request.version != 1
        || !request.x.is_finite()
        || !request.y.is_finite()
        || request.items.is_empty()
    {
        return false;
    }
    let mut ids = HashSet::with_capacity(request.items.len());
    request
        .items
        .iter()
        .all(|item| !item.id.is_empty() && !item.label.is_empty() && ids.insert(item.id.as_str()))
}

pub fn partition_items(items: &[NativeContextMenuItem]) -> Vec<ContextMenuSection<'_>> {
    let non_destructive = items.iter().filter(|item| !item.destructive);
    let destructive: Vec<&NativeContextMenuItem> =
        items.iter().filter(|item| item.destructive).collect();
    let mut sections: Vec<(Option<&str>, ContextMenuSection<'_>)> = Vec::new();
    let mut section_index_by_group: HashMap<&str, usize> = HashMap::new();

    for item in non_destructive {
        let group = item
            .group
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty());
        let label = item
            .group_label
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty());
        if let Some(group_key) = group {
            if let Some(&existing_index) = section_index_by_group.get(group_key) {
                let section = &mut sections[existing_index].1;
                if section.label.is_none() {
                    section.label = label;
                }
                section.items.push(item);
                continue;
            }
            section_index_by_group.insert(group_key, sections.len());
            sections.push((
                Some(group_key),
                ContextMenuSection {
                    label,
                    items: vec![item],
                },
            ));
        } else if let Some((None, last)) = sections.last_mut() {
            if last.label.is_none() {
                last.label = label;
            }
            last.items.push(item);
        } else {
            sections.push((
                None,
                ContextMenuSection {
                    label,
                    items: vec![item],
                },
            ));
        }
    }
    if !destructive.is_empty() {
        sections.push((
            None,
            ContextMenuSection {
                label: None,
                items: destructive,
            },
        ));
    }
    sections.into_iter().map(|(_, section)| section).collect()
}

struct InFlightGuard;

impl InFlightGuard {
    fn acquire() -> Option<Self> {
        CONTEXT_MENU_IN_FLIGHT
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .ok()
            .map(|_| Self)
    }
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        CONTEXT_MENU_IN_FLIGHT.store(false, Ordering::Release);
    }
}

fn ensure_menu_css() {
    use gtk::prelude::*;
    MENU_CSS_ONCE.call_once(|| {
        if let Some(screen) = gtk::gdk::Screen::default() {
            let provider = gtk::CssProvider::new();
            let css = b"menuitem.clanky-destructive-menu-item:not(:hover) label { color: #e01b24; }\n\
menuitem.clanky-section-header-menu-item label { font-size: 0.82em; font-weight: 600; opacity: 0.7; }";
            if provider.load_from_data(css).is_ok() {
                gtk::StyleContext::add_provider_for_screen(
                    &screen,
                    &provider,
                    gtk::STYLE_PROVIDER_PRIORITY_APPLICATION,
                );
            }
        }
    });
}

fn anchor_rect(
    x: f64,
    y: f64,
    offset_x: i32,
    offset_y: i32,
    width: i32,
    height: i32,
) -> gtk::gdk::Rectangle {
    let max_x = width.saturating_sub(1).max(0) as f64;
    let max_y = height.saturating_sub(1).max(0) as f64;
    let clamped_x = x.round().clamp(0.0, max_x) as i32;
    let clamped_y = y.round().clamp(0.0, max_y) as i32;
    gtk::gdk::Rectangle::new(
        offset_x.saturating_add(clamped_x),
        offset_y.saturating_add(clamped_y),
        1,
        1,
    )
}

pub fn show(
    app: &AppHandle,
    request: NativeContextMenuRequest,
) -> Result<Option<String>, String> {
    use gtk::prelude::*;

    let Some(_guard) = InFlightGuard::acquire() else {
        return Ok(None);
    };

    let (tx, rx) = mpsc::channel::<Result<Option<String>, String>>();
    let app_handle = app.clone();
    app.run_on_main_thread(move || {
        ensure_menu_css();

        let Some(webview_window) = app_handle.get_webview_window("main") else {
            let _ = tx.send(Err("Main window is unavailable for native context menu.".to_owned()));
            return;
        };

        let anchor_widget: Option<gtk::Widget> = webview_window
            .default_vbox()
            .ok()
            .map(|vbox| vbox.upcast::<gtk::Widget>())
            .or_else(|| {
                webview_window
                    .gtk_window()
                    .ok()
                    .map(|window| window.upcast::<gtk::Widget>())
            });
        let Some(anchor_widget) = anchor_widget else {
            let _ = tx.send(Err("GTK window is unavailable for native context menu.".to_owned()));
            return;
        };
        if !anchor_widget.is_realized() || !anchor_widget.is_visible() {
            let _ = tx.send(Err("GTK window is not visible for native context menu.".to_owned()));
            return;
        }
        let Some(gdk_window) = anchor_widget.window() else {
            let _ = tx.send(Err("GDK anchor window is unavailable for native context menu.".to_owned()));
            return;
        };

        let menu = gtk::Menu::new();
        menu.set_attach_widget(Some(&anchor_widget));

        let selected: Rc<RefCell<Option<String>>> = Rc::new(RefCell::new(None));
        let was_mapped: Rc<Cell<bool>> = Rc::new(Cell::new(false));
        let sender: Rc<RefCell<Option<mpsc::Sender<Result<Option<String>, String>>>>> =
            Rc::new(RefCell::new(Some(tx)));
        let sections = partition_items(&request.items);

        for (section_index, section) in sections.iter().enumerate() {
            if section_index > 0 {
                let separator = gtk::SeparatorMenuItem::new();
                separator.show();
                menu.append(&separator);
            }
            if let Some(label) = section.label {
                let header = gtk::MenuItem::with_label(label);
                header.set_sensitive(false);
                header
                    .style_context()
                    .add_class("clanky-section-header-menu-item");
                header.show();
                menu.append(&header);
            }
            for item in &section.items {
                let menu_item = gtk::MenuItem::with_label(&item.label);
                menu_item.set_sensitive(!item.disabled);
                if item.destructive && !item.disabled {
                    menu_item
                        .style_context()
                        .add_class("clanky-destructive-menu-item");
                }
                if !item.disabled {
                    let id = item.id.clone();
                    let selected_ref = Rc::clone(&selected);
                    let sender_ref = Rc::clone(&sender);
                    menu_item.connect_activate(move |_| {
                        *selected_ref.borrow_mut() = Some(id.clone());
                        if let Some(tx) = sender_ref.borrow_mut().take() {
                            let _ = tx.send(Ok(Some(id.clone())));
                        }
                    });
                }
                menu_item.show();
                menu.append(&menu_item);
            }
        }

        let mapped_ref = Rc::clone(&was_mapped);
        menu.connect_map(move |_| {
            mapped_ref.set(true);
        });

        // Keep the popup menu alive until GTK finishes dispatching selection/dismiss signals.
        let retained_menu: Rc<RefCell<Option<gtk::Menu>>> = Rc::new(RefCell::new(Some(menu.clone())));
        let finish = {
            let selected = Rc::clone(&selected);
            let was_mapped = Rc::clone(&was_mapped);
            let sender = Rc::clone(&sender);
            let retained_menu = Rc::clone(&retained_menu);
            move || {
                let selected_idle = Rc::clone(&selected);
                let mapped_idle = Rc::clone(&was_mapped);
                let sender_idle = Rc::clone(&sender);
                let retained_idle = Rc::clone(&retained_menu);
                gtk::glib::idle_add_local_once(move || {
                    if let Some(tx) = sender_idle.borrow_mut().take() {
                        let choice = selected_idle.borrow().clone();
                        let result = if choice.is_some() || mapped_idle.get() {
                            Ok(choice)
                        } else {
                            Err("Unable to present the native context menu.".to_owned())
                        };
                        let _ = tx.send(result);
                    }
                    if let Some(menu) = retained_idle.borrow_mut().take() {
                        menu.detach();
                    }
                });
            }
        };

        let finish_selection_done = finish.clone();
        menu.connect_selection_done(move |_| {
            finish_selection_done();
        });
        let finish_hide = finish.clone();
        menu.connect_hide(move |_| {
            finish_hide();
        });

        let allocation = anchor_widget.allocation();
        let (offset_x, offset_y) = if anchor_widget.has_window() {
            (0, 0)
        } else {
            (allocation.x(), allocation.y())
        };
        let rect = anchor_rect(
            request.x,
            request.y,
            offset_x,
            offset_y,
            allocation.width(),
            allocation.height(),
        );

        for child in menu.children() {
            child.show_all();
        }
        menu.popup_at_rect(
            &gdk_window,
            &rect,
            gtk::gdk::Gravity::NorthWest,
            gtk::gdk::Gravity::NorthWest,
            None,
        );
        let presented = menu.is_visible() && menu.toplevel().is_some_and(|w| w.is_visible());
        if !presented {
            if let Some(tx) = sender.borrow_mut().take() {
                let _ = tx.send(Err("Unable to present the native context menu.".to_owned()));
            }
            if let Some(menu) = retained_menu.borrow_mut().take() {
                menu.detach();
            }
        }
    })
    .map_err(|error| format!("Cannot present the native context menu: {error}"))?;

    rx.recv()
        .map_err(|_| "The native context menu closed unexpectedly.".to_owned())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(
        id: &str,
        label: &str,
        group: Option<&str>,
        group_label: Option<&str>,
        destructive: bool,
    ) -> NativeContextMenuItem {
        NativeContextMenuItem {
            id: id.to_owned(),
            label: label.to_owned(),
            system_image: None,
            group: group.map(str::to_owned),
            group_label: group_label.map(str::to_owned),
            disabled: false,
            destructive,
        }
    }

    #[test]
    fn validates_request_constraints() {
        let valid = NativeContextMenuRequest {
            version: 1,
            x: 120.0,
            y: 240.0,
            aria_label: Some("Actions".to_owned()),
            items: vec![item("rename", "Rename", Some("manage"), Some("Manage"), false)],
        };
        assert!(validate_request(&valid));

        let wrong_version = NativeContextMenuRequest {
            version: 2,
            ..valid.clone()
        };
        assert!(!validate_request(&wrong_version));

        let non_finite = NativeContextMenuRequest {
            x: f64::NAN,
            ..valid.clone()
        };
        assert!(!validate_request(&non_finite));

        let empty_items = NativeContextMenuRequest {
            items: vec![],
            ..valid.clone()
        };
        assert!(!validate_request(&empty_items));

        let duplicate_ids = NativeContextMenuRequest {
            items: vec![
                item("dup", "First", None, None, false),
                item("dup", "Second", None, None, false),
            ],
            ..valid
        };
        assert!(!validate_request(&duplicate_ids));
    }

    #[test]
    fn partitions_contiguous_groups_with_labels_and_headerless_destructive_last() {
        let items = vec![
            item("delete", "Delete", Some("danger"), Some("Danger"), true),
            item("plan", "Plan", Some("inspect"), Some(" Inspect "), false),
            item("diff", "Diff", Some(" inspect "), None, false),
            item("workspace", "Go to workspace", Some("navigate"), None, false),
            item("rename", "Rename", Some("manage"), None, false),
            item("pin", "Pin to sidebar", Some("manage"), Some("Manage"), false),
            item("purge", "Purge runs", None, None, true),
        ];

        let sections = partition_items(&items);
        let summary: Vec<(Option<&str>, Vec<&str>)> = sections
            .into_iter()
            .map(|section| {
                (
                    section.label,
                    section
                        .items
                        .into_iter()
                        .map(|entry| entry.id.as_str())
                        .collect(),
                )
            })
            .collect();
        assert_eq!(
            summary,
            vec![
                (Some("Inspect"), vec!["plan", "diff"]),
                (None, vec!["workspace"]),
                (Some("Manage"), vec!["rename", "pin"]),
                (None, vec!["delete", "purge"]),
            ]
        );
    }

    #[test]
    fn merges_non_contiguous_items_sharing_group_key() {
        let items = vec![
            item("new-chat", "New Chat here", Some("navigate"), Some("Navigate"), false),
            item("rename", "Rename", Some("manage"), Some("Manage"), false),
            item("plan", "Plan", Some("inspect"), Some("Inspect"), false),
            item("private", "Mark as private", Some("manage"), Some("Manage"), false),
            item("pin", "Pin to sidebar", Some("manage"), Some("Manage"), false),
            item("delete", "Delete", None, None, true),
        ];

        let sections = partition_items(&items);
        let summary: Vec<(Option<&str>, Vec<&str>)> = sections
            .into_iter()
            .map(|section| {
                (
                    section.label,
                    section
                        .items
                        .into_iter()
                        .map(|entry| entry.id.as_str())
                        .collect(),
                )
            })
            .collect();
        assert_eq!(
            summary,
            vec![
                (Some("Navigate"), vec!["new-chat"]),
                (Some("Manage"), vec!["rename", "private", "pin"]),
                (Some("Inspect"), vec!["plan"]),
                (None, vec!["delete"]),
            ]
        );
    }

    #[test]
    fn computes_clamped_anchor_rect_for_window_offset() {
        let inside = anchor_rect(120.4, 80.6, 0, 32, 800, 600);
        assert_eq!(inside.x(), 120);
        assert_eq!(inside.y(), 113);
        assert_eq!(inside.width(), 1);
        assert_eq!(inside.height(), 1);

        let clamped = anchor_rect(-15.0, 999.0, 10, 20, 400, 300);
        assert_eq!(clamped.x(), 10);
        assert_eq!(clamped.y(), 319);
    }

    #[test]
    fn deserializes_camel_case_group_label() {
        let json = r#"{
            "version": 1,
            "x": 10,
            "y": 20,
            "items": [{
                "id": "plan",
                "label": "Plan",
                "group": "inspect",
                "groupLabel": "Inspect"
            }]
        }"#;
        let parsed: NativeContextMenuRequest = serde_json::from_str(json).expect("valid request");
        assert_eq!(parsed.items[0].group_label.as_deref(), Some("Inspect"));
    }
}
