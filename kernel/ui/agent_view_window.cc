#include "chrome/browser/agent_kernel/ui/agent_view_window.h"

#include <algorithm>
#include <utility>

#include "base/functional/bind.h"
#include "base/strings/utf_string_conversions.h"
#include "build/build_config.h"
#include "chrome/browser/agent_kernel/ui/gador_native_ui_config.h"
#include "chrome/browser/profiles/profile.h"
#include "content/public/browser/web_contents.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/base/ui_base_types.h"
#include "ui/display/display.h"
#include "ui/display/screen.h"
#include "ui/gfx/geometry/insets.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/text_constants.h"
#include "ui/views/background.h"
#include "ui/views/controls/button/md_text_button.h"
#include "ui/views/controls/label.h"
#include "ui/views/controls/webview/webview.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/layout/box_layout_view.h"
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

  // 使用纵向容器承载可选顶部登录横幅 + 主 WebView。
  auto root = std::make_unique<views::BoxLayoutView>();
  root->SetOrientation(views::BoxLayout::Orientation::kVertical);
  root->SetCrossAxisAlignment(views::BoxLayout::CrossAxisAlignment::kStretch);

  auto banner = std::make_unique<views::BoxLayoutView>();
  banner->SetOrientation(views::BoxLayout::Orientation::kHorizontal);
  banner->SetCrossAxisAlignment(views::BoxLayout::CrossAxisAlignment::kCenter);
  banner->SetInsideBorderInsets(gfx::Insets::VH(8, 14));
  banner->SetBetweenChildSpacing(12);
  banner->SetBackground(
      views::CreateSolidBackground(SkColorSetRGB(0x1E, 0x29, 0x3B)));
  banner->SetVisible(false);

  auto label = std::make_unique<views::Label>(
      u"人工登录中 — Agent 已暂停读写与截图");
  label->SetHorizontalAlignment(gfx::ALIGN_LEFT);
  label->SetEnabledColor(SkColorSetRGB(0xF8, 0xFA, 0xFC));
  views::Label* label_raw = banner->AddChildView(std::move(label));
  banner->SetFlexForView(label_raw, 1);

  auto complete_btn = std::make_unique<views::MdTextButton>(
      base::BindRepeating(&AgentViewWindow::OnCompleteLoginButtonPressed,
                          self->weak_factory_.GetWeakPtr()),
      u"我已登录，交回 AI");
  complete_btn->SetStyle(ui::ButtonStyle::kProminent);
  views::MdTextButton* btn_raw = banner->AddChildView(std::move(complete_btn));

  views::BoxLayoutView* banner_raw = root->AddChildView(std::move(banner));

  // 使用非 OTR 原始 Profile 构造 WebView，避免 private/scoped（OTR）空间关闭时
  // DeleteSoon 延迟析构的 WebView 持有已销毁的 OTR Profile 悬空引用。
  auto web_view = std::make_unique<views::WebView>(profile->GetOriginalProfile());
  views::WebView* web_view_raw = root->AddChildView(std::move(web_view));
  root->SetFlexForView(web_view_raw, 1);

  self->root_view_ = root.get();
  self->login_banner_ = banner_raw;
  self->login_label_ = label_raw;
  self->complete_login_button_ = btn_raw;
  self->web_view_ = web_view_raw;
  self->delegate_->SetContentsView(std::move(root));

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
  on_complete_login_.Reset();
  root_view_ = nullptr;
  login_banner_ = nullptr;
  login_label_ = nullptr;
  complete_login_button_ = nullptr;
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

void AgentViewWindow::SetLoginBanner(const std::string& domain,
                                     base::RepeatingClosure on_complete_login) {
  if (detached_ || !login_banner_ || !login_label_) {
    return;
  }
  on_complete_login_ = std::move(on_complete_login);
  const std::string text = domain.empty()
                               ? "人工登录中 — Agent 已暂停读写与截图"
                               : ("请完成 " + domain +
                                  " 登录 — Agent 已暂停读写与截图");
  login_label_->SetText(base::UTF8ToUTF16(text));
  login_banner_->SetVisible(true);
  if (root_view_) {
    root_view_->InvalidateLayout();
  }
}

void AgentViewWindow::ClearLoginBanner() {
  on_complete_login_.Reset();
  if (detached_ || !login_banner_) {
    return;
  }
  login_banner_->SetVisible(false);
  if (root_view_) {
    root_view_->InvalidateLayout();
  }
}

void AgentViewWindow::OnCompleteLoginButtonPressed() {
  if (detached_) {
    return;
  }
  auto cb = on_complete_login_;
  if (cb) {
    cb.Run();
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
