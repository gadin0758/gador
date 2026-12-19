#include "chrome/browser/agent_kernel/ui/gador_background.h"

#include <memory>
#include <utility>

#include "base/functional/bind.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/lifetime/browser_shutdown.h"
#include "chrome/browser/lifetime/termination_notification.h"
#include "chrome/browser/profiles/keep_alive/profile_keep_alive_types.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/status_icons/status_icon.h"
#include "chrome/browser/status_icons/status_tray.h"
#include "chrome/browser/ui/browser_commands.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/profile_browser_collection.h"
#include "chrome/browser/ui/views/tabs/dragging/tab_drag_controller.h"
#include "components/keep_alive_registry/keep_alive_types.h"
#include "content/public/browser/browser_thread.h"
#include "third_party/skia/include/core/SkBitmap.h"
#include "third_party/skia/include/core/SkCanvas.h"
#include "third_party/skia/include/core/SkPaint.h"
#include "third_party/skia/include/core/SkPathBuilder.h"
#include "ui/base/base_window.h"
#include "ui/gfx/image/image_skia.h"

namespace agent_kernel {
namespace {

constexpr int kExit = 1;

// Small-size rendition of the R in assets/icon.svg for the native Linux tray.
gfx::ImageSkia TrayImage() {
  SkBitmap bitmap;
  bitmap.allocN32Pixels(48, 48);
  bitmap.eraseColor(SK_ColorTRANSPARENT);
  SkCanvas canvas(bitmap);
  SkPaint paint;
  paint.setAntiAlias(true);
  paint.setColor(0xff17223e);
  canvas.drawRoundRect(SkRect::MakeXYWH(1, 1, 46, 46), 11, 11, paint);
  SkPathBuilder mark;
  mark.setFillType(SkPathFillType::kEvenOdd);
  mark.moveTo(13, 40)
      .lineTo(13, 8)
      .lineTo(26, 8)
      .cubicTo(40, 8, 40, 24, 30, 27)
      .lineTo(39, 40)
      .lineTo(30, 40)
      .lineTo(22, 29)
      .lineTo(20, 29)
      .lineTo(20, 40)
      .close();
  mark.moveTo(20, 14)
      .lineTo(26, 14)
      .cubicTo(32, 14, 32, 23, 26, 23)
      .lineTo(20, 23)
      .close();
  paint.setColor(0xffb9d9ff);
  canvas.drawPath(mark.detach(), paint);
  bitmap.setImmutable();
  return gfx::ImageSkia::CreateFrom1xBitmap(bitmap);
}

}  // namespace

GadorBackground::GadorBackground(Profile* profile, bool show_tray)
    : profile_(profile),
      profile_pin_(profile, ProfileKeepAliveOrigin::kRemoteDebugging),
      process_pin_(std::in_place,
                   KeepAliveOrigin::REMOTE_DEBUGGING,
                   KeepAliveRestartOption::DISABLED),
      terminating_(browser_shutdown::AddAppTerminatingCallback(
          base::BindOnce(&GadorBackground::OnTerminating,
                         base::Unretained(this)))) {
  if (!show_tray || !g_browser_process) {
    return;
  }
  tray_ = g_browser_process->status_tray();
  if (!tray_) {
    return;
  }
  icon_ = tray_->CreateStatusIcon(StatusTray::OTHER_ICON, TrayImage(),
                                  u"打开 Gador");
  if (!icon_) {
    return;
  }
  // Linux exports the click action as the first D-Bus menu item.
  icon_->AddObserver(this);
  auto menu = std::make_unique<StatusIconMenuModel>(this);
  menu->AddItem(kExit, u"退出 Gador");
  icon_->SetContextMenu(std::move(menu));
}

GadorBackground::~GadorBackground() {
  if (icon_) {
    icon_->RemoveObserver(this);
    tray_->RemoveStatusIcon(icon_);
  }
}

void GadorBackground::OnStatusIconClicked() {
  if (!process_pin_ || browser_shutdown::IsTryingToQuit()) {
    return;
  }
  auto* windows = ProfileBrowserCollection::GetForProfile(profile_);
  if (auto* browser = windows->FindTabbedBrowser()) {
    browser->GetWindow()->Show();
    browser->GetWindow()->Activate();
    return;
  }
  chrome::NewEmptyWindow(profile_);
}

void GadorBackground::ExecuteCommand(int command_id, int /*event_flags*/) {
  if (command_id == kExit && process_pin_ &&
      !browser_shutdown::IsTryingToQuit()) {
    // Leave the menu callback before closing widgets. Use the same command as
    // the application menu so downloads and beforeunload can still cancel.
    content::GetUIThreadTaskRunner({})->PostTask(
        FROM_HERE, base::BindOnce([] {
          // A tab drag can veto window closure after Exit sets trying-to-quit,
          // leaving both tray actions disabled. Check at dispatch so a retry
          // after dropping the tab works, and coalesce queued quit requests.
          if (browser_shutdown::HasShutdownStarted() ||
              browser_shutdown::IsTryingToQuit() ||
              TabDragController::IsActive()) {
            return;
          }
          chrome::Exit();
        }));
  }
}

void GadorBackground::OnTerminating() {
  // Only release after Chromium has committed to quit. The profile stays
  // valid for IPC and CDP cleanup until PostMainMessageLoopRun.
  process_pin_.reset();
}

}  // namespace agent_kernel
