#include "chrome/browser/agent_kernel/ui/agent_view_window.h"

#include <algorithm>
#include <utility>

#include "base/strings/utf_string_conversions.h"
#include "build/build_config.h"
#include "chrome/browser/agent_kernel/ui/gador_native_ui_config.h"
#include "chrome/browser/profiles/profile.h"
#include "content/public/browser/web_contents.h"
#include "ui/display/display.h"
#include "ui/display/screen.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/views/controls/webview/webview.h"
#include "ui/views/widget/widget.h"
#include "ui/views/widget/widget_delegate.h"

#if BUILDFLAG(IS_OZONE)
#include "ui/ozone/public/ozone_platform.h"
#endif

namespace agent_kernel {
namespace {

constexpr char kWindowName[] = "GadorAgentView";
// Wayland app_id 与 X11 WM_CLASS 均与 gador 桌面入口保持一致。
constexpr char kAppId[] = "gador";
constexpr int kMinWidth = 480;
constexpr int kMinHeight = 360;

gfx::Rect ComputeBounds(const gfx::Size& viewport) {
  int width = std::max(viewport.width(), kMinWidth);
  int height = std::max(viewport.height(), kMinHeight);
  if (auto* screen = display::Screen::Get()) {
    const gfx::Rect work = screen->GetPrimaryDisplay().work_area();
    if (work.width() >= kMinWidth) {
      width = std::clamp(viewport.width(), kMinWidth, work.width());
    }
    if (work.height() >= kMinHeight) {
      height = std::clamp(viewport.height(), kMinHeight, work.height());
    }
  }
  return gfx::Rect(gfx::Size(width, height));
}

}  // namespace

AgentViewWindow::AgentViewWindow() = default;

// static
std::unique_ptr<AgentViewWindow> AgentViewWindow::Create(
    Profile* profile,
    const std::string& page_id,
    content::WebContents* web_contents,
    const gfx::Size& viewport,
    UserClosedCallback on_user_closed) {
  if (!profile || !web_contents) {
    return nullptr;
  }

  auto self = std::unique_ptr<AgentViewWindow>(new AgentViewWindow());
  self->page_id_ = page_id;
  self->on_user_closed_ = std::move(on_user_closed);

  // 使用标准 WidgetDelegate + TYPE_WINDOW，由 Chromium Linux 帧（NativeFrameViewLinux /
  // FrameViewLinux）直接提供原生标题栏与关闭/最小化/最大化按钮。
  self->delegate_ = std::make_unique<views::WidgetDelegate>();
  self->delegate_->SetCanResize(true);
  self->delegate_->SetCanMaximize(true);
  self->delegate_->SetCanMinimize(true);
  self->delegate_->SetShowTitle(true);

  // 使用非 OTR 原始 Profile 构造 WebView，避免 private（OTR）空间关闭时
  // DeleteSoon 延迟析构的 WebView 持有已销毁的 OTR Profile 悬空引用。
  auto web_view = std::make_unique<views::WebView>(profile->GetOriginalProfile());
  self->web_view_ = web_view.get();
  self->delegate_->SetContentsView(std::move(web_view));

  views::Widget::InitParams params(
      views::Widget::InitParams::CLIENT_OWNS_WIDGET,
      views::Widget::InitParams::TYPE_WINDOW);
  params.name = kWindowName;
  params.bounds = ComputeBounds(viewport);
  params.delegate = self->delegate_.get();
#if BUILDFLAG(IS_OZONE)
  // Wayland 协议不允许客户端自行指定全局屏幕坐标。
  if (!::ui::OzonePlatform::GetInstance()
           ->GetPlatformProperties()
           .supports_global_screen_coordinates) {
    params.bounds.set_origin({});
  }
#endif
#if BUILDFLAG(IS_LINUX)
  params.wm_class_class = kAppId;
  params.wayland_app_id = kAppId;
#endif

  self->widget_ = std::make_unique<views::Widget>();
  self->widget_->AddObserver(self.get());
  self->widget_->Init(std::move(params));

  // 先显示并校验顶层原生窗口可用，再绑定 WebContents，保证创建失败时绝不
  // 将 WebContents 从 AgentOffscreenHost 摘出（失败零突变不变量）。
  self->widget_->Show();
  if (!self->widget_->GetNativeWindow() || !self->widget_->IsVisible()) {
    self->Detach();
    return nullptr;
  }

  // 非 owning 挂载：绝不使用 SetOwnedWebContents，避免覆盖 AgentWebContentsDelegate
  // 导致 JS 弹窗治理和弹窗捕获失效。
  self->web_view_->SetWebContents(web_contents);
  self->Observe(web_contents);
  self->UpdateTitle();
  self->ActivateAndFocus();

  // 兜底确保渲染进程收到 VISIBLE 通知（与 AgentOffscreenHost 保持一致）。
  web_contents->UpdateWebContentsVisibility(content::Visibility::VISIBLE);
  return self;
}

AgentViewWindow::~AgentViewWindow() {
  Detach();
  // ~Widget() 会负责关闭并清理原生窗口。
  widget_.reset();
}

void AgentViewWindow::Detach() {
  if (detached_) {
    return;
  }
  detached_ = true;
  Observe(nullptr);
  if (web_view_) {
    // 解除 WebView 绑定并触发 NativeViewHostAura 分离，保留底层 WebContents 存活；
    // 随即清空 raw_ptr，避免后续 widget_.reset() 销毁子树后留下悬空指针。
    web_view_->SetWebContents(nullptr);
    web_view_ = nullptr;
  }
  if (widget_) {
    widget_->RemoveObserver(this);
  }
  on_user_closed_.Reset();
}

void AgentViewWindow::ActivateAndFocus() {
  if (widget_) {
    widget_->Activate();
  }
  if (web_view_) {
    web_view_->RequestFocus();
  }
}

void AgentViewWindow::OnWidgetClosing(views::Widget* widget) {
  if (detached_) {
    return;
  }
  // 先移出关闭回调再 Detach，避免 Detach 清空回调导致外层收不到关闭通知。
  UserClosedCallback cb = std::move(on_user_closed_);
  Detach();
  if (cb) {
    cb.Run();
  }
}

void AgentViewWindow::TitleWasSet(content::NavigationEntry* entry) {
  UpdateTitle();
}

void AgentViewWindow::WebContentsDestroyed() {
  Detach();
}

void AgentViewWindow::UpdateTitle() {
  if (!widget_ || !delegate_ || !web_contents()) {
    return;
  }
  const std::u16string page_title = web_contents()->GetTitle();
  const auto& cfg = views_ui::GadorNativeUiConfig::GetInstance()->Get();
  delegate_->SetTitle(base::UTF8ToUTF16(cfg.window_title_suffix) +
                      (page_title.empty() ? u"" : u" · ") + page_title);
  widget_->UpdateWindowTitle();
}

}  // namespace agent_kernel
