#ifndef CHROME_BROWSER_AGENT_KERNEL_UI_AGENT_VIEW_WINDOW_H_
#define CHROME_BROWSER_AGENT_KERNEL_UI_AGENT_VIEW_WINDOW_H_

#include <memory>
#include <string>

#include "base/functional/callback.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "content/public/browser/web_contents_observer.h"
#include "ui/gfx/geometry/size.h"
#include "ui/views/widget/widget_observer.h"

class Profile;

namespace content {
class WebContents;
}  // namespace content

namespace views {
class BoxLayoutView;
class Label;
class MdTextButton;
class WebView;
class Widget;
class WidgetDelegate;
}  // namespace views

namespace agent_kernel {

// 承载单个 Agent 离屏 WebContents 的真实顶层桌面窗口。
// 本类绝不接管 WebContents 所有权，也绝不重载或重建页面。
class AgentViewWindow : public views::WidgetObserver,
                        public content::WebContentsObserver {
 public:
  using UserClosedCallback = base::RepeatingClosure;

  // 创建、显示并尝试激活顶层窗口。若无法建立可见的顶层窗口则返回 nullptr，
  // 调用方必须返回诚实错误且不得修改任何控制状态。
  static std::unique_ptr<AgentViewWindow> Create(
      Profile* profile,
      const std::string& page_id,
      content::WebContents* web_contents,
      const gfx::Size& viewport,
      UserClosedCallback on_user_closed);

  AgentViewWindow(const AgentViewWindow&) = delete;
  AgentViewWindow& operator=(const AgentViewWindow&) = delete;
  ~AgentViewWindow() override;

  // 幂等卸载：将 WebView 与 WebContents 解绑（原生视图保持存活），
  // 取消 Widget 监听并清空关闭回调；可在 OnWidgetClosing() 中安全调用。
  void Detach();

  void ActivateAndFocus();

  // 展示顶部人工登录提示栏与「我已登录，交回 AI」手动兜底按钮。
  void SetLoginBanner(const std::string& domain,
                      base::RepeatingClosure on_complete_login);

  // 隐藏顶部登录提示栏并清空回调。
  void ClearLoginBanner();

  // views::WidgetObserver:
  void OnWidgetClosing(views::Widget* widget) override;

  // content::WebContentsObserver:
  void TitleWasSet(content::NavigationEntry* entry) override;
  void WebContentsDestroyed() override;

 private:
  AgentViewWindow();
  void UpdateTitle();
  void OnCompleteLoginButtonPressed();

  // 必须声明在 widget_ 之前，确保 WidgetDelegate 的生命周期长于 Widget。
  std::unique_ptr<views::WidgetDelegate> delegate_;
  std::unique_ptr<views::Widget> widget_;
  raw_ptr<views::BoxLayoutView> root_view_ = nullptr;
  raw_ptr<views::BoxLayoutView> login_banner_ = nullptr;
  raw_ptr<views::Label> login_label_ = nullptr;
  raw_ptr<views::MdTextButton> complete_login_button_ = nullptr;
  raw_ptr<views::WebView> web_view_ = nullptr;
  std::string page_id_;
  UserClosedCallback on_user_closed_;
  base::RepeatingClosure on_complete_login_;
  bool detached_ = false;
  base::WeakPtrFactory<AgentViewWindow> weak_factory_{this};
};

}  // namespace agent_kernel

#endif  // CHROME_BROWSER_AGENT_KERNEL_UI_AGENT_VIEW_WINDOW_H_
