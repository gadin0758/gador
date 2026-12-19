#ifndef CHROME_BROWSER_AGENT_KERNEL_UI_GADOR_BACKGROUND_H_
#define CHROME_BROWSER_AGENT_KERNEL_UI_GADOR_BACKGROUND_H_

#include <optional>

#include "base/callback_list.h"
#include "base/memory/raw_ptr.h"
#include "chrome/browser/profiles/keep_alive/scoped_profile_keep_alive.h"
#include "chrome/browser/status_icons/status_icon_menu_model.h"
#include "chrome/browser/status_icons/status_icon_observer.h"
#include "components/keep_alive_registry/scoped_keep_alive.h"

class Profile;
class StatusIcon;
class StatusTray;

namespace agent_kernel {

// Owned by browser main parts, independent of individual Browser windows.
class GadorBackground final : public StatusIconObserver,
                              public StatusIconMenuModel::Delegate {
 public:
  GadorBackground(Profile* profile, bool show_tray);
  ~GadorBackground() override;

  void OnStatusIconClicked() override;
  void ExecuteCommand(int command_id, int event_flags) override;

 private:
  void OnTerminating();

  const raw_ptr<Profile> profile_;
  ScopedProfileKeepAlive profile_pin_;
  std::optional<ScopedKeepAlive> process_pin_;
  raw_ptr<StatusTray> tray_ = nullptr;
  raw_ptr<StatusIcon> icon_ = nullptr;
  base::CallbackListSubscription terminating_;
};

}  // namespace agent_kernel

#endif  // CHROME_BROWSER_AGENT_KERNEL_UI_GADOR_BACKGROUND_H_
