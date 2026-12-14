#include "chrome/browser/agent_kernel/ui/gador_toolbar_controls.h"

#include <algorithm>
#include <cmath>
#include <string>
#include <unordered_map>
#include <utility>

#include "base/strings/utf_string_conversions.h"
#include "base/time/time.h"
#include "cc/paint/paint_flags.h"
#include "cc/paint/paint_shader.h"
#include "chrome/browser/agent_kernel/agent_space_manager.h"
#include "chrome/browser/agent_kernel/core/security_guard.h"
#include "chrome/browser/agent_kernel/ui/gador_native_ui_config.h"
#include "chrome/browser/profiles/profile.h"
#include "content/public/browser/web_contents.h"
#include "third_party/skia/include/core/SkColor.h"
#include "third_party/skia/include/core/SkPoint.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/color/color_id.h"
#include "ui/color/color_provider.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/color_utils.h"
#include "ui/gfx/font_list.h"
#include "ui/gfx/geometry/insets.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/geometry/size.h"
#include "ui/views/controls/button/button.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/widget/widget.h"

namespace agent_kernel::views_ui {

namespace {

// Compact native 28x28 circular/rounded icon button painted directly in Skia.
class GadorIconButton : public views::Button {
  METADATA_HEADER(GadorIconButton, views::Button)

 public:
  enum class Kind { kLayout, kIncognito, kSettingsR };

  GadorIconButton(Kind kind,
                  const std::u16string& tooltip,
                  base::RepeatingClosure on_click)
      : views::Button(base::BindRepeating(
            [](base::RepeatingClosure cb, const ::ui::Event&) {
              if (cb) {
                cb.Run();
              }
            },
            std::move(on_click))),
        kind_(kind) {
    SetTooltipText(tooltip);
    SetPreferredSize(gfx::Size(28, 28));
    SetFocusBehavior(FocusBehavior::ACCESSIBLE_ONLY);
  }

  void PaintButtonContents(gfx::Canvas* canvas) override {
    const gfx::RectF bounds(GetLocalBounds());
    const bool hovered = GetState() == STATE_HOVERED || GetState() == STATE_PRESSED;

    // Subtle luminous pill backdrop
    cc::PaintFlags bg;
    bg.setAntiAlias(true);
    if (kind_ == Kind::kSettingsR) {
      const SkPoint pts[2] = {SkPoint::Make(0, 0),
                              SkPoint::Make(bounds.width(), bounds.height())};
      const SkColor4f colors[2] = {
          SkColor4f{0.31f, 0.55f, 1.0f, hovered ? 1.0f : 0.90f},
          SkColor4f{0.55f, 0.36f, 0.96f, hovered ? 1.0f : 0.90f}};
      const SkScalar pos[2] = {0.0f, 1.0f};
      bg.setShader(cc::PaintShader::MakeLinearGradient(
          pts, colors, pos, 2, SkTileMode::kClamp));
      canvas->DrawRoundRect(gfx::RectF(3, 3, 22, 22), 7.0f, bg);

      // Luminous capital "R"
      gfx::FontList font("Inter, Sans, 13px");
      canvas->DrawStringRectWithFlags(
          u"R", font.DeriveWithWeight(gfx::Font::Weight::BOLD), SK_ColorWHITE,
          gfx::Rect(3, 3, 22, 22),
          gfx::Canvas::TEXT_ALIGN_CENTER | gfx::Canvas::NO_SUBPIXEL_RENDERING);
      return;
    }

    if (hovered) {
      bg.setColor(kind_ == Kind::kIncognito
                      ? SkColorSetARGB(55, 176, 97, 255)
                      : SkColorSetARGB(45, 125, 152, 255));
      canvas->DrawRoundRect(gfx::RectF(1, 1, 26, 26), 13.0f, bg);
    }

    cc::PaintFlags stroke;
    stroke.setAntiAlias(true);
    stroke.setStyle(cc::PaintFlags::kStroke_Style);
    stroke.setStrokeWidth(1.6f);
    stroke.setStrokeCap(cc::PaintFlags::kRound_Cap);
    stroke.setStrokeJoin(cc::PaintFlags::kRound_Join);
    stroke.setColor(hovered ? SkColorSetARGB(255, 220, 230, 255)
                            : SkColorSetARGB(215, 160, 174, 204));

    if (kind_ == Kind::kLayout) {
      // Vertical sidebar / layout toggle wireframe
      canvas->DrawRoundRect(gfx::RectF(6, 7, 16, 14), 3.0f, stroke);
      canvas->DrawLine(gfx::PointF(11.5f, 7.0f), gfx::PointF(11.5f, 21.0f),
                       stroke);
    } else if (kind_ == Kind::kIncognito) {
      // Minimalist incognito hat + glasses icon
      canvas->DrawLine(gfx::PointF(5.5f, 13.0f), gfx::PointF(22.5f, 13.0f),
                       stroke);
      canvas->DrawLine(gfx::PointF(8.0f, 13.0f), gfx::PointF(10.0f, 7.5f),
                       stroke);
      canvas->DrawLine(gfx::PointF(10.0f, 7.5f), gfx::PointF(18.0f, 7.5f),
                       stroke);
      canvas->DrawLine(gfx::PointF(18.0f, 7.5f), gfx::PointF(20.0f, 13.0f),
                       stroke);
      canvas->DrawCircle(gfx::PointF(10.2f, 18.2f), 2.5f, stroke);
      canvas->DrawCircle(gfx::PointF(17.8f, 18.2f), 2.5f, stroke);
      canvas->DrawLine(gfx::PointF(12.7f, 18.2f), gfx::PointF(15.3f, 18.2f),
                       stroke);
    }
  }

 private:
  Kind kind_;
};

BEGIN_METADATA(GadorIconButton)
END_METADATA

}  // namespace

// Pearlescent white-to-periwinkle-blue concentric luminous halo pill for AI
// running status inside Chromium's native ToolbarView.
class GadorAiBeaconPill : public views::Button {
  METADATA_HEADER(GadorAiBeaconPill, views::Button)

 public:
  explicit GadorAiBeaconPill(base::RepeatingClosure on_click)
      : views::Button(base::BindRepeating(
            [](base::RepeatingClosure cb, const ::ui::Event&) {
              if (cb) {
                cb.Run();
              }
            },
            std::move(on_click))) {
    SetTooltipText(u"查看 AI 正在运行的独立空间");
    SetFocusBehavior(FocusBehavior::ACCESSIBLE_ONLY);
    SetVisible(false);
  }

  ~GadorAiBeaconPill() override { anim_timer_.Stop(); }

  void Update(bool active,
              bool paused,
              size_t count,
              size_t waiting_count,
              const std::string& active_agent_name,
              bool pending_nav) {
    active_ = active || waiting_count > 0 || pending_nav;
    paused_ = paused;
    count_ = count;
    waiting_count_ = waiting_count;
    active_agent_name_ = active_agent_name;
    pending_nav_ = pending_nav;
    SetVisible(active_);

    if (!active_ || (paused_ && !pending_nav_)) {
      anim_timer_.Stop();
    } else if (!anim_timer_.IsRunning()) {
      anim_timer_.Start(FROM_HERE, base::Milliseconds(33),
                        base::BindRepeating(&GadorAiBeaconPill::OnTick,
                                            base::Unretained(this)));
    }
    PreferredSizeChanged();
    SchedulePaint();
  }

  gfx::Size CalculatePreferredSize(
      const views::SizeBounds& available_size) const override {
    if (!active_) {
      return gfx::Size(0, 0);
    }
    if (!active_agent_name_.empty()) {
      const int extra = static_cast<int>(
          std::min<size_t>(active_agent_name_.size(), 14)) * 7;
      return gfx::Size(std::clamp(88 + extra, 118, 176), 28);
    }
    return gfx::Size(124, 28);
  }

  void PaintButtonContents(gfx::Canvas* canvas) override {
    if (!active_) {
      return;
    }
    const gfx::RectF bounds(GetLocalBounds());
    const bool hovered = GetState() == STATE_HOVERED || GetState() == STATE_PRESSED;
    const bool dark_theme =
        GetColorProvider() &&
        color_utils::IsDark(GetColorProvider()->GetColor(ui::kColorFrameActive));
    const bool warn_mode = paused_ || pending_nav_;

    // Pill surface
    cc::PaintFlags pill;
    pill.setAntiAlias(true);
    pill.setColor(warn_mode
                      ? SkColorSetARGB(hovered ? 92 : 62, 245, 158, 11)
                      : SkColorSetARGB(hovered ? 88 : 54, 79, 114, 255));
    canvas->DrawRoundRect(gfx::RectF(1, 2, bounds.width() - 2, 24), 12.0f,
                          pill);

    cc::PaintFlags border;
    border.setAntiAlias(true);
    border.setStyle(cc::PaintFlags::kStroke_Style);
    border.setStrokeWidth(1.0f);
    border.setColor(warn_mode ? SkColorSetARGB(185, 245, 158, 11)
                              : SkColorSetARGB(180, 99, 130, 255));
    canvas->DrawRoundRect(gfx::RectF(1, 2, bounds.width() - 2, 24), 12.0f,
                          border);

    // Concentric luminous halo beacon (pearlescent white core -> periwinkle blue)
    const SkPoint center = SkPoint::Make(15.0f, 14.0f);
    const float wave = paused_
                           ? 0.5f
                           : 0.5f + 0.5f * static_cast<float>(std::sin(phase_));

    // Diffuse outer aura
    {
      const SkColor4f c_in =
          warn_mode ? SkColor4f{1.0f, 0.71f, 0.28f, 0.48f}
                    : SkColor4f{0.39f, 0.52f, 1.0f, 0.44f + 0.16f * wave};
      const SkColor4f c_out = SkColor4f{c_in.fR, c_in.fG, c_in.fB, 0.0f};
      const SkColor4f colors[2] = {c_in, c_out};
      const SkScalar pos[2] = {0.0f, 1.0f};
      cc::PaintFlags aura;
      aura.setAntiAlias(true);
      aura.setShader(cc::PaintShader::MakeRadialGradient(
          center, 9.0f + 2.2f * wave, colors, pos, 2, SkTileMode::kClamp));
      canvas->DrawCircle(gfx::PointF(center.fX, center.fY), 11.5f, aura);
    }

    // Concentric expanding delicate ring
    if (!paused_) {
      cc::PaintFlags ring;
      ring.setAntiAlias(true);
      ring.setStyle(cc::PaintFlags::kStroke_Style);
      ring.setStrokeWidth(1.0f);
      ring.setColor(SkColorSetARGB(
          static_cast<U8CPU>(165 * (1.0f - wave)), warn_mode ? 245 : 110,
          warn_mode ? 158 : 140, warn_mode ? 11 : 255));
      canvas->DrawCircle(gfx::PointF(center.fX, center.fY), 5.5f + 5.0f * wave,
                         ring);
    }

    // Pearlescent white-centered glowing core orb
    {
      const SkColor4f colors[3] = {
          SkColor4f{1.0f, 1.0f, 1.0f, 1.0f},
          warn_mode ? SkColor4f{1.0f, 0.90f, 0.68f, 1.0f}
                    : SkColor4f{0.86f, 0.90f, 1.0f, 1.0f},
          warn_mode ? SkColor4f{0.96f, 0.62f, 0.04f, 1.0f}
                    : SkColor4f{0.31f, 0.46f, 0.98f, 1.0f}};
      const SkScalar pos[3] = {0.0f, 0.42f, 1.0f};
      cc::PaintFlags core;
      core.setAntiAlias(true);
      core.setShader(cc::PaintShader::MakeRadialGradient(
          center, 4.4f, colors, pos, 3, SkTileMode::kClamp));
      canvas->DrawCircle(gfx::PointF(center.fX, center.fY), 4.4f, core);
    }

    std::string label_utf8;
    if (pending_nav_) {
      label_utf8 = "⚠ 跨站待批";
    } else if (!active_agent_name_.empty()) {
      std::string short_name = active_agent_name_.substr(0, 12);
      label_utf8 = (paused_ ? "暂停:" : "AI:") + short_name;
    } else if (count_ > 0) {
      label_utf8 = paused_ ? ("已停止 (" + std::to_string(count_) + ")")
                           : ("AI 运行 (" + std::to_string(count_) + ")");
    } else {
      label_utf8 = "等待区 (" + std::to_string(waiting_count_) + ")";
    }

    const SkColor text_color =
        warn_mode
            ? (dark_theme ? SkColorSetRGB(255, 224, 150)
                          : SkColorSetRGB(146, 64, 14))
            : (dark_theme ? SkColorSetRGB(224, 232, 255)
                          : SkColorSetRGB(30, 58, 138));
    gfx::FontList font("Inter, Noto Sans CJK SC, Sans, 12px");
    canvas->DrawStringRectWithFlags(
        base::UTF8ToUTF16(label_utf8),
        font.DeriveWithWeight(gfx::Font::Weight::SEMIBOLD), text_color,
        gfx::Rect(27, 2, bounds.width() - 32, 24),
        gfx::Canvas::TEXT_ALIGN_LEFT | gfx::Canvas::NO_SUBPIXEL_RENDERING);
  }

 private:
  void OnTick() {
    phase_ += 0.095;
    if (phase_ > 6.28318530718) {
      phase_ -= 6.28318530718;
    }
    SchedulePaint();
  }

  bool active_ = false;
  bool paused_ = false;
  size_t count_ = 0;
  size_t waiting_count_ = 0;
  bool pending_nav_ = false;
  std::string active_agent_name_;
  double phase_ = 0.0;
  base::RepeatingTimer anim_timer_;
};

BEGIN_METADATA(GadorAiBeaconPill)
END_METADATA

// Immediate Stop-AI / Resume-AI pill button mounted directly in ToolbarView.
class GadorStopAiButton : public views::Button {
  METADATA_HEADER(GadorStopAiButton, views::Button)

 public:
  explicit GadorStopAiButton(base::RepeatingClosure on_click)
      : views::Button(base::BindRepeating(
            [](base::RepeatingClosure cb, const ::ui::Event&) {
              if (cb) {
                cb.Run();
              }
            },
            std::move(on_click))) {
    SetTooltipText(u"立即停止 / 恢复 AI 操作");
    SetFocusBehavior(FocusBehavior::ACCESSIBLE_ONLY);
    SetVisible(false);
  }

  void Update(bool active, bool paused) {
    active_ = active;
    paused_ = paused;
    SetVisible(active_);
    SetTooltipText(paused_ ? u"恢复 AI 继续运行" : u"立即停止 AI 操作并冻结写入");
    PreferredSizeChanged();
    SchedulePaint();
  }

  gfx::Size CalculatePreferredSize(
      const views::SizeBounds& available_size) const override {
    return active_ ? gfx::Size(64, 28) : gfx::Size(0, 0);
  }

  void PaintButtonContents(gfx::Canvas* canvas) override {
    if (!active_) {
      return;
    }
    const gfx::RectF bounds(GetLocalBounds());
    const bool hovered = GetState() == STATE_HOVERED || GetState() == STATE_PRESSED;

    cc::PaintFlags bg;
    bg.setAntiAlias(true);
    bg.setColor(paused_ ? SkColorSetARGB(hovered ? 92 : 64, 125, 152, 255)
                        : SkColorSetARGB(hovered ? 110 : 76, 255, 93, 115));
    canvas->DrawRoundRect(gfx::RectF(1, 2, bounds.width() - 2, 24), 12.0f, bg);

    cc::PaintFlags border;
    border.setAntiAlias(true);
    border.setStyle(cc::PaintFlags::kStroke_Style);
    border.setStrokeWidth(1.0f);
    border.setColor(paused_ ? SkColorSetARGB(160, 125, 152, 255)
                            : SkColorSetARGB(180, 255, 93, 115));
    canvas->DrawRoundRect(gfx::RectF(1, 2, bounds.width() - 2, 24), 12.0f,
                          border);

    const std::u16string label = paused_ ? u"▶ 恢复" : u"■ 停止";
    gfx::FontList font("Inter, Noto Sans CJK SC, Sans, 11px");
    canvas->DrawStringRectWithFlags(
        label, font.DeriveWithWeight(gfx::Font::Weight::SEMIBOLD),
        paused_ ? SkColorSetRGB(224, 232, 255) : SkColorSetRGB(255, 152, 168),
        gfx::Rect(2, 2, bounds.width() - 4, 24),
        gfx::Canvas::TEXT_ALIGN_CENTER | gfx::Canvas::NO_SUBPIXEL_RENDERING);
  }

 private:
  bool active_ = false;
  bool paused_ = false;
};

BEGIN_METADATA(GadorStopAiButton)
END_METADATA

// Compact one-click "交给 AI / 收回" pill allowing the user to hand any
// already-open webpage directly to AI (or reclaim it without closing).
class GadorHandoverButton : public views::Button {
  METADATA_HEADER(GadorHandoverButton, views::Button)

 public:
  explicit GadorHandoverButton(base::RepeatingClosure on_click)
      : views::Button(base::BindRepeating(
            [](base::RepeatingClosure cb, const ::ui::Event&) {
              if (cb) {
                cb.Run();
              }
            },
            std::move(on_click))) {
    SetTooltipText(u"将当前网页交给 AI 操作");
    SetFocusBehavior(FocusBehavior::ACCESSIBLE_ONLY);
    SetVisible(false);
  }

  void Update(bool eligible,
              bool is_ai_tab,
              bool persistent,
              const std::string& agent_name,
              bool pending_nav) {
    eligible_ = eligible;
    is_ai_tab_ = is_ai_tab;
    persistent_ = persistent;
    agent_name_ = agent_name;
    pending_nav_ = pending_nav;
    SetVisible(eligible_);
    if (pending_nav_) {
      SetTooltipText(u"当前网页有 AI 跨站跳转请求待宿主审批");
    } else if (!agent_name_.empty()) {
      SetTooltipText(base::UTF8ToUTF16("已分配给 " + agent_name_ +
                                       "（点击切换分配、设持续开放或收回）"));
    } else if (is_ai_tab_) {
      SetTooltipText(u"管理当前 AI 网页分配、持续开放或收回");
    } else {
      SetTooltipText(u"手动将当前网页分配给等待区 AI 或设为持续开放");
    }
    PreferredSizeChanged();
    SchedulePaint();
  }

  gfx::Size CalculatePreferredSize(
      const views::SizeBounds& available_size) const override {
    if (!eligible_) {
      return gfx::Size(0, 0);
    }
    if (pending_nav_) {
      return gfx::Size(86, 28);
    }
    if (!agent_name_.empty()) {
      return gfx::Size(74, 28);
    }
    return gfx::Size(72, 28);
  }

  void PaintButtonContents(gfx::Canvas* canvas) override {
    if (!eligible_) {
      return;
    }
    const gfx::RectF bounds(GetLocalBounds());
    const bool hovered =
        GetState() == STATE_HOVERED || GetState() == STATE_PRESSED;
    const bool dark_theme =
        GetColorProvider() &&
        color_utils::IsDark(GetColorProvider()->GetColor(ui::kColorFrameActive));

    cc::PaintFlags bg;
    bg.setAntiAlias(true);
    if (pending_nav_) {
      bg.setColor(SkColorSetARGB(hovered ? 120 : 84, 245, 158, 11));
    } else {
      bg.setColor(is_ai_tab_
                      ? SkColorSetARGB(hovered ? 96 : 64, 99, 130, 255)
                      : SkColorSetARGB(hovered ? 62 : 30, 99, 130, 255));
    }
    canvas->DrawRoundRect(gfx::RectF(1, 2, bounds.width() - 2, 24), 12.0f, bg);

    cc::PaintFlags border;
    border.setAntiAlias(true);
    border.setStyle(cc::PaintFlags::kStroke_Style);
    border.setStrokeWidth(1.0f);
    border.setColor(pending_nav_
                        ? SkColorSetARGB(210, 245, 158, 11)
                        : (is_ai_tab_
                               ? SkColorSetARGB(185, 99, 130, 255)
                               : SkColorSetARGB(hovered ? 140 : 90, 99, 130, 255)));
    canvas->DrawRoundRect(gfx::RectF(1, 2, bounds.width() - 2, 24), 12.0f,
                          border);

    const std::u16string label =
        pending_nav_
            ? u"审批跳转 ▾"
            : (is_ai_tab_ ? (persistent_ ? u"常驻 AI ▾" : u"分配/收回 ▾")
                          : u"分配 AI ▾");
    const SkColor text_color =
        pending_nav_
            ? (dark_theme ? SkColorSetRGB(255, 224, 150)
                          : SkColorSetRGB(146, 64, 14))
            : (dark_theme ? SkColorSetRGB(196, 212, 255)
                          : SkColorSetRGB(37, 70, 196));
    gfx::FontList font("Inter, Noto Sans CJK SC, Sans, 11px");
    canvas->DrawStringRectWithFlags(
        label, font.DeriveWithWeight(gfx::Font::Weight::MEDIUM), text_color,
        gfx::Rect(2, 2, bounds.width() - 4, 24),
        gfx::Canvas::TEXT_ALIGN_CENTER | gfx::Canvas::NO_SUBPIXEL_RENDERING);
  }

 private:
  bool eligible_ = false;
  bool is_ai_tab_ = false;
  bool persistent_ = false;
  bool pending_nav_ = false;
  std::string agent_name_;
};

BEGIN_METADATA(GadorHandoverButton)
END_METADATA

GadorToolbarControls::Callbacks::Callbacks() = default;
GadorToolbarControls::Callbacks::Callbacks(Callbacks&&) = default;
GadorToolbarControls::Callbacks& GadorToolbarControls::Callbacks::operator=(
    Callbacks&&) = default;
GadorToolbarControls::Callbacks::~Callbacks() = default;

GadorToolbarControls::GadorToolbarControls(Profile* profile,
                                           Callbacks callbacks)
    : profile_(profile ? profile->GetOriginalProfile() : nullptr),
      callbacks_(std::move(callbacks)) {
  auto* layout = SetLayoutManager(std::make_unique<views::BoxLayout>(
      views::BoxLayout::Orientation::kHorizontal, gfx::Insets::VH(0, 4), 4));
  layout->set_cross_axis_alignment(
      views::BoxLayout::CrossAxisAlignment::kCenter);

  ai_beacon_pill_ = AddChildView(
      std::make_unique<GadorAiBeaconPill>(callbacks_.on_open_ai_space));
  stop_ai_button_ = AddChildView(std::make_unique<GadorStopAiButton>(
      base::BindRepeating(&GadorToolbarControls::OnStopOrResumeAi,
                          base::Unretained(this))));
  handover_button_ = AddChildView(std::make_unique<GadorHandoverButton>(
      base::BindRepeating(&GadorToolbarControls::OnShowAllocationMenu,
                          base::Unretained(this))));

  const auto& ui_cfg = GadorNativeUiConfig::GetInstance()->Get();
  // Native vertical sidebar <-> top tab bar layout switcher
  if (ui_cfg.show_layout_toggle) {
    AddChildView(std::make_unique<GadorIconButton>(
        GadorIconButton::Kind::kLayout, u"切换竖向侧边栏 / 顶部标签栏",
        callbacks_.on_toggle_vertical_tabs));
  }

  // Compact native Incognito (隐私窗口) button
  if (ui_cfg.show_incognito_button) {
    AddChildView(std::make_unique<GadorIconButton>(
        GadorIconButton::Kind::kIncognito, u"打开隐私窗口（无痕）",
        callbacks_.on_open_incognito));
  }

  // Optional R shortcut (default false since Gador settings are fused into
  // native chrome://settings — avoids duplicate button next to User Avatar)
  if (ui_cfg.show_settings_button) {
    AddChildView(std::make_unique<GadorIconButton>(
        GadorIconButton::Kind::kSettingsR, u"Gador 设置",
        callbacks_.on_open_settings));
  }

  if (profile_) {
    poll_timer_.Start(FROM_HERE, base::Milliseconds(350),
                      base::BindRepeating(&GadorToolbarControls::PollAgentState,
                                          base::Unretained(this)));
  }
}

GadorToolbarControls::~GadorToolbarControls() {
  poll_timer_.Stop();
  ai_beacon_pill_ = nullptr;
  stop_ai_button_ = nullptr;
  handover_button_ = nullptr;
  profile_ = nullptr;
}

void GadorToolbarControls::PollAgentState() {
  if (!profile_) {
    return;
  }
  auto* manager = AgentSpaceManagerFactory::GetForProfile(profile_);
  if (!manager) {
    return;
  }
  const auto pages = manager->ListPages(std::nullopt);
  const size_t count = pages.size();
  const bool active = count > 0;

  size_t waiting_count = 0;
  for (const auto& ag : manager->ListAgents()) {
    if (ag.state == "waiting") {
      ++waiting_count;
    }
  }

  bool any_running = false;
  if (active) {
    std::unordered_map<std::string, ControlState> states;
    for (const auto& sp : manager->ListSpaces()) {
      states[sp.space_id] = sp.control_state;
    }
    for (const auto& pg : pages) {
      auto it = states.find(pg.space_id);
      if (it == states.end() || it->second != ControlState::kUserActive) {
        any_running = true;
        break;
      }
    }
  }
  const bool paused = active && !any_running;

  bool next_tab_is_ai = false;
  bool next_tab_eligible = false;
  bool next_tab_persistent = false;
  bool next_tab_pending_nav = false;
  std::string next_tab_agent_name;
  if (callbacks_.get_active_web_contents) {
    if (content::WebContents* wc = callbacks_.get_active_web_contents.Run()) {
      const auto badge = AgentSpaceManager::GetWebContentsAiBadge(wc);
      next_tab_is_ai = (badge.state != TabAiState::kNone);
      next_tab_persistent = badge.persistent_open;
      next_tab_pending_nav = badge.has_pending_nav;
      next_tab_agent_name = badge.agent_name;
      const GURL& url = wc->GetVisibleURL();
      const std::string spec = url.is_valid() ? url.spec() : "";
      next_tab_eligible =
          next_tab_is_ai ||
          (!spec.empty() && core::CheckAgentUrlPolicy(spec).Allowed() &&
           (url.SchemeIsHTTPOrHTTPS() || spec == "about:blank"));
    }
  }

  if (active != ai_active_ || paused != ai_paused_ ||
      count != active_page_count_ || waiting_count != waiting_agent_count_ ||
      next_tab_is_ai != active_tab_is_ai_ ||
      next_tab_eligible != active_tab_eligible_ ||
      next_tab_persistent != active_tab_persistent_ ||
      next_tab_pending_nav != active_tab_pending_nav_ ||
      next_tab_agent_name != active_tab_agent_name_) {
    ai_active_ = active;
    ai_paused_ = paused;
    active_page_count_ = count;
    waiting_agent_count_ = waiting_count;
    active_tab_is_ai_ = next_tab_is_ai;
    active_tab_eligible_ = next_tab_eligible;
    active_tab_persistent_ = next_tab_persistent;
    active_tab_pending_nav_ = next_tab_pending_nav;
    active_tab_agent_name_ = next_tab_agent_name;
    ai_beacon_pill_->Update(ai_active_, ai_paused_, active_page_count_,
                            waiting_agent_count_, active_tab_agent_name_,
                            active_tab_pending_nav_);
    stop_ai_button_->Update(ai_active_, ai_paused_);
    if (handover_button_) {
      handover_button_->Update(active_tab_eligible_, active_tab_is_ai_,
                               active_tab_persistent_, active_tab_agent_name_,
                               active_tab_pending_nav_);
    }
    PreferredSizeChanged();
  }
}

namespace {
constexpr int kCmdApproveNavOnce = 1001;
constexpr int kCmdApproveNavDomain = 1002;
constexpr int kCmdDenyNav = 1003;
constexpr int kCmdTakeoverAndContinueLogin = 1004;
constexpr int kCmdTogglePersistent = 1010;
constexpr int kCmdReclaimAi = 1011;
constexpr int kCmdOpenOverview = 1012;
constexpr int kCmdEgressAudit = 1020;
constexpr int kCmdEgressExfil = 1021;
constexpr int kCmdEgressStrict = 1022;
constexpr int kCmdWriteReadOnly = 1030;
constexpr int kCmdWriteConfirm = 1031;
constexpr int kCmdWriteFull = 1032;
constexpr int kCmdAssignAgentBase = 2000;
}  // namespace

void GadorToolbarControls::OnShowAllocationMenu() {
  if (!profile_ || !handover_button_ || !callbacks_.get_active_web_contents) {
    return;
  }
  auto* manager = AgentSpaceManagerFactory::GetForProfile(profile_);
  content::WebContents* wc = callbacks_.get_active_web_contents.Run();
  if (!manager || !wc) {
    return;
  }

  alloc_menu_model_ = std::make_unique<ui::SimpleMenuModel>(this);
  menu_agent_ids_.clear();
  menu_pending_nav_req_id_.clear();
  menu_pending_nav_page_id_.clear();
  menu_active_space_id_.clear();
  menu_active_page_id_.clear();
  menu_active_egress_policy_.clear();
  menu_active_write_policy_.clear();

  const auto page_id = manager->FindPageIdByWebContents(wc);
  if (page_id.has_value()) {
    menu_active_page_id_ = *page_id;
    EffectiveEgressPolicyInfo pol;
    if (manager->GetEffectiveEgressPolicy(std::nullopt, *page_id, &pol).ok) {
      menu_active_space_id_ = pol.space_id;
      menu_active_egress_policy_ =
          core::EgressPolicyToString(pol.effective_egress_policy);
      menu_active_write_policy_ = core::WritePolicyToString(pol.write_policy);
    }
    const auto pending = manager->ListPendingNavigations(*page_id);
    if (!pending.empty()) {
      menu_pending_nav_req_id_ = pending[0].request_id;
      menu_pending_nav_page_id_ = pending[0].page_id;
      alloc_menu_model_->AddItem(
          kCmdApproveNavOnce,
          base::UTF8ToUTF16("✓ 允许本次跳转到 " + pending[0].target_domain));
      alloc_menu_model_->AddItem(
          kCmdApproveNavDomain,
          base::UTF8ToUTF16("✓ 始终允许该域名 (" + pending[0].target_domain + ")"));
      alloc_menu_model_->AddItem(
          kCmdTakeoverAndContinueLogin,
          base::UTF8ToUTF16("接管并继续登录 (" + pending[0].target_domain + ")"));
      alloc_menu_model_->AddItem(kCmdDenyNav, u"✕ 拒绝本次跨站跳转");
      alloc_menu_model_->AddSeparator(ui::NORMAL_SEPARATOR);
    }
  }

  const auto agents = manager->ListAgents();
  if (agents.empty()) {
    alloc_menu_model_->AddItem(kCmdOpenOverview,
                               u"等待区暂无在线 AI（点击打开 AI 总览）");
  } else {
    for (size_t i = 0; i < agents.size(); ++i) {
      menu_agent_ids_.push_back(agents[i].agent_id);
      std::string suffix =
          agents[i].state == "waiting"
              ? " [等待区]"
              : (" [已持 " + std::to_string(agents[i].assigned_page_count) + " 页]");
      alloc_menu_model_->AddItem(
          kCmdAssignAgentBase + static_cast<int>(i),
          base::UTF8ToUTF16("分配给 " + agents[i].agent_name + suffix));
    }
  }

  alloc_menu_model_->AddSeparator(ui::NORMAL_SEPARATOR);
  alloc_menu_model_->AddCheckItem(kCmdTogglePersistent,
                                  u"设为持续开放（允许 AI 一直使用）");
  if (!menu_active_space_id_.empty()) {
    alloc_menu_model_->AddSeparator(ui::NORMAL_SEPARATOR);
    alloc_menu_model_->AddCheckItem(kCmdEgressAudit, u"出站策略：仅审计 (audit)");
    alloc_menu_model_->AddCheckItem(kCmdEgressExfil,
                                    u"出站策略：防外泄 (enforce_exfil)");
    alloc_menu_model_->AddCheckItem(kCmdEgressStrict,
                                    u"出站策略：严格同站 (enforce_strict)");
    alloc_menu_model_->AddSeparator(ui::NORMAL_SEPARATOR);
    alloc_menu_model_->AddCheckItem(kCmdWriteReadOnly,
                                    u"写策略：只读 (read_only)");
    alloc_menu_model_->AddCheckItem(kCmdWriteConfirm,
                                    u"写策略：写前确认 (confirm)");
    alloc_menu_model_->AddCheckItem(kCmdWriteFull, u"写策略：完整交互 (full)");
  }
  if (active_tab_is_ai_) {
    alloc_menu_model_->AddItem(kCmdReclaimAi, u"收回 AI（释放控制权）");
  }
  alloc_menu_model_->AddSeparator(ui::NORMAL_SEPARATOR);
  alloc_menu_model_->AddItem(kCmdOpenOverview, u"打开 AI 等待区与分配总览");

  alloc_menu_runner_ = std::make_unique<views::MenuRunner>(
      alloc_menu_model_.get(), views::MenuRunner::HAS_MNEMONICS);
  alloc_menu_runner_->RunMenuAt(
      GetWidget(), nullptr, handover_button_->GetBoundsInScreen(),
      views::MenuAnchorPosition::kTopRight,
      ui::mojom::MenuSourceType::kMouse);
}

bool GadorToolbarControls::IsCommandIdChecked(int command_id) const {
  if (command_id == kCmdTogglePersistent) {
    return active_tab_persistent_;
  }
  if (command_id == kCmdEgressAudit) {
    return menu_active_egress_policy_ == "audit";
  }
  if (command_id == kCmdEgressExfil) {
    return menu_active_egress_policy_ == "enforce_exfil";
  }
  if (command_id == kCmdEgressStrict) {
    return menu_active_egress_policy_ == "enforce_strict";
  }
  if (command_id == kCmdWriteReadOnly) {
    return menu_active_write_policy_ == "read_only";
  }
  if (command_id == kCmdWriteConfirm) {
    return menu_active_write_policy_ == "confirm";
  }
  if (command_id == kCmdWriteFull) {
    return menu_active_write_policy_ == "full";
  }
  return false;
}

void GadorToolbarControls::ExecuteCommand(int command_id, int /*event_flags*/) {
  if (!profile_ || !callbacks_.get_active_web_contents) {
    return;
  }
  auto* manager = AgentSpaceManagerFactory::GetForProfile(profile_);
  content::WebContents* wc = callbacks_.get_active_web_contents.Run();
  if (!manager || !wc) {
    return;
  }

  if (command_id == kCmdApproveNavOnce && !menu_pending_nav_req_id_.empty()) {
    manager->ResolveNavigationApproval(menu_pending_nav_req_id_, "allow_once",
                                       /*execute_now=*/true);
  } else if (command_id == kCmdApproveNavDomain &&
             !menu_pending_nav_req_id_.empty()) {
    manager->ResolveNavigationApproval(menu_pending_nav_req_id_, "allow_domain",
                                       /*execute_now=*/true);
  } else if (command_id == kCmdDenyNav && !menu_pending_nav_req_id_.empty()) {
    manager->ResolveNavigationApproval(menu_pending_nav_req_id_, "deny",
                                       /*execute_now=*/false);
  } else if (command_id == kCmdTakeoverAndContinueLogin &&
             !menu_pending_nav_req_id_.empty()) {
    // Hand control to the human first, then let the approved redirect run:
    // the space is USER_ACTIVE, so the rest of the login/SSO chain is never
    // intercepted (see AgentSpaceManager::CheckCrossDomainNavigation).
    // Fail closed: if the space cannot be resolved or the takeover itself
    // fails, the pending navigation MUST stay blocked. Approving it would let
    // the redirect run while the Agent still owns the space.
    bool takeover_ok = false;
    if (auto space_id =
            manager->GetSpaceIdForPage(menu_pending_nav_page_id_);
        space_id.has_value()) {
      takeover_ok =
          manager->RequestTakeover(*space_id, menu_pending_nav_page_id_,
                                   "host_login_takeover")
              .ok;
    }
    if (takeover_ok) {
      manager->ResolveNavigationApproval(menu_pending_nav_req_id_, "allow_once",
                                         /*execute_now=*/true);
    }
  } else if (command_id == kCmdTogglePersistent) {
    manager->SetNativeTabPersistent(wc, !active_tab_persistent_, true, {});
  } else if (command_id == kCmdEgressAudit && !menu_active_page_id_.empty()) {
    manager->SetPageEgressPolicy(menu_active_page_id_,
                                 core::EgressPolicy::kAudit);
  } else if (command_id == kCmdEgressExfil && !menu_active_page_id_.empty()) {
    manager->SetPageEgressPolicy(menu_active_page_id_,
                                 core::EgressPolicy::kEnforceExfil);
  } else if (command_id == kCmdEgressStrict && !menu_active_page_id_.empty()) {
    manager->SetPageEgressPolicy(menu_active_page_id_,
                                 core::EgressPolicy::kEnforceStrict);
  } else if (command_id == kCmdWriteReadOnly && !menu_active_space_id_.empty()) {
    manager->SetSpaceWritePolicy(menu_active_space_id_,
                                 core::WritePolicy::kReadOnly);
  } else if (command_id == kCmdWriteConfirm && !menu_active_space_id_.empty()) {
    manager->SetSpaceWritePolicy(menu_active_space_id_,
                                 core::WritePolicy::kConfirm);
  } else if (command_id == kCmdWriteFull && !menu_active_space_id_.empty()) {
    manager->SetSpaceWritePolicy(menu_active_space_id_,
                                 core::WritePolicy::kFull);
  } else if (command_id == kCmdReclaimAi) {
    manager->DetachNativeTab(wc);
  } else if (command_id == kCmdOpenOverview) {
    if (callbacks_.on_open_ai_space) {
      callbacks_.on_open_ai_space.Run();
    }
  } else if (command_id >= kCmdAssignAgentBase) {
    size_t idx = static_cast<size_t>(command_id - kCmdAssignAgentBase);
    if (idx < menu_agent_ids_.size()) {
      manager->AssignNativeTab(wc, menu_agent_ids_[idx], std::nullopt,
                               std::nullopt, {});
    }
  }
  PollAgentState();
}

void GadorToolbarControls::OnStopOrResumeAi() {
  if (!profile_) {
    return;
  }
  auto* manager = AgentSpaceManagerFactory::GetForProfile(profile_);
  if (!manager) {
    return;
  }
  const auto spaces = manager->ListSpaces();
  if (ai_paused_) {
    for (const auto& sp : spaces) {
      if (sp.control_state == ControlState::kUserActive) {
        manager->ReleaseTakeover(sp.space_id);
      }
    }
  } else {
    for (const auto& sp : spaces) {
      if (sp.control_state != ControlState::kUserActive) {
        manager->RequestTakeover(sp.space_id, std::nullopt,
                                 "user_native_toolbar_stop");
      }
    }
  }
  PollAgentState();
}

BEGIN_METADATA(GadorToolbarControls)
END_METADATA

}  // namespace agent_kernel::views_ui
