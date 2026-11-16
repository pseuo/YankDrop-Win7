import { useEffect, useMemo, useState } from 'react';
import {
  Alert,
  App as AntdApp,
  Button,
  Card,
  DatePicker,
  Divider,
  Drawer,
  Empty,
  Form,
  Image,
  Input,
  InputNumber,
  Popconfirm,
  Radio,
  Segmented,
  Space,
  Switch,
  Table,
  Tag,
  Tooltip,
  Typography,
  Upload,
} from 'antd';
import type { UploadFile } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import {
  DeleteOutlined,
  EditOutlined,
  ExportOutlined,
  PictureOutlined,
  PlusOutlined,
  ReloadOutlined,
} from '@ant-design/icons';
import dayjs from 'dayjs';
import {
  BANNER_FORMAT_LABEL,
  BANNER_IMAGE_MAX_BYTES,
  BANNER_IMAGE_MIME_TYPES,
  BANNER_SLOT_DESCRIPTION,
  BANNER_SLOT_LABEL,
  BANNER_STATE_LABEL,
  BANNER_TONE_LABEL,
  type AdminBanner,
  type BannerFormat,
  type BannerSlot,
  type BannerTone,
  type UpsertBannerInput,
} from '@yankdrop/shared';
import { adminApi, friendlyError } from '@/lib/api';
import { useQuery } from '@/lib/use-query';
import { formatDateTime } from '@/lib/format';
import { adminPalette } from '@/lib/theme';

/**
 * 首页公告 / 广告位管理。
 *
 * 三个刻意的决定：
 *
 * 1. **不分页、不做搜索**。公告是「同时挂着的几条」，总量个位数。
 *    给它一套分页与搜索，等于暗示这是个会增长的列表，而真正该被看见的
 *    信号是「挂太多了，应该下掉几条」。
 *
 * 2. **表单一改就保存，不攒「保存」按钮**。这里每一项都是独立的一条内容
 *    （不像系统设置那样牵动全站策略），所以每次编辑都直接落到那一条上。
 *    代价是一次误改立刻生效——用「停用开关」而不是「撤销」来兜，
 *    因为停用比撤销更符合运营的心智。
 *
 * 3. **状态用四态标签而不是「启用/停用」**。「已停用」是人的决定，
 *    「待开始 / 已结束」是时间未到。混成两态之后，运营会去手动改一条
 *    「明明开着却没展示」的公告，而它其实只是在等排期。
 */
export function BannersPage() {
  const { message } = AntdApp.useApp();
  const [slot, setSlot] = useState<BannerSlot>('notice');
  const { data, loading, error, reload } = useQuery<AdminBanner[]>(
    () => adminApi.banners(slot),
    [slot],
  );

  /** 正在编辑的那一条；`'new'` 表示新建，null 表示抽屉关着 */
  const [editing, setEditing] = useState<AdminBanner | 'new' | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const toggleEnabled = async (row: AdminBanner, enabled: boolean) => {
    setBusyId(row.id);
    try {
      await adminApi.updateBanner(row.id, { enabled });
      message.success(enabled ? '已上线' : '已下线');
      reload();
    } catch (err) {
      message.error(friendlyError(err));
    } finally {
      setBusyId(null);
    }
  };

  const remove = async (row: AdminBanner) => {
    setBusyId(row.id);
    try {
      await adminApi.deleteBanner(row.id);
      message.success('已删除');
      reload();
    } catch (err) {
      message.error(friendlyError(err));
    } finally {
      setBusyId(null);
    }
  };

  const columns: ColumnsType<AdminBanner> = useMemo(
    () => [
      {
        title: '内容',
        dataIndex: 'body',
        render: (_v, row) => (
          <Space size={10} align="start">
            {row.format === 'image' && row.imageUrl ? (
              <Image
                src={row.imageUrl}
                alt={row.imageAlt ?? ''}
                width={64}
                height={40}
                style={{ objectFit: 'cover', borderRadius: 6, flex: '0 0 auto' }}
                preview={{ mask: '预览' }}
              />
            ) : (
              <span
                style={{
                  display: 'grid',
                  placeItems: 'center',
                  width: 64,
                  height: 40,
                  borderRadius: 6,
                  background: adminPalette.bgSubtle,
                  color: adminPalette.textPlaceholder,
                  flex: '0 0 auto',
                }}
              >
                <PictureOutlined />
              </span>
            )}
            <div style={{ minWidth: 0, maxWidth: 420 }}>
              <Space size={6} wrap>
                <Tag color={adminPalette.primary} style={{ marginInlineEnd: 0 }}>
                  {BANNER_FORMAT_LABEL[row.format]}
                </Tag>
                <Tag style={{ marginInlineEnd: 0 }}>{BANNER_TONE_LABEL[row.tone]}</Tag>
                <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                  排序 {row.sortOrder}
                </Typography.Text>
              </Space>
              <Typography.Paragraph
                style={{ fontSize: 12, margin: '4px 0 0' }}
                ellipsis={{ rows: 2, tooltip: row.format === 'text' ? row.body : undefined }}
              >
                {/* html 形态在列表里只给一句提示：把标签原文铺出来对运营没有帮助 */}
                {row.format === 'html' ? '（富文本内容，点右侧编辑查看）' : row.body || '—'}
              </Typography.Paragraph>
              {row.linkUrl && (
                <Typography.Text type="secondary" style={{ fontSize: 11 }} ellipsis>
                  <ExportOutlined /> {row.linkUrl}
                </Typography.Text>
              )}
            </div>
          </Space>
        ),
      },
      {
        title: '状态',
        dataIndex: 'state',
        width: 108,
        render: (state: AdminBanner['state']) => (
          <Tag
            color={
              state === 'live'
                ? adminPalette.success
                : state === 'scheduled'
                  ? adminPalette.info
                  : state === 'ended'
                    ? adminPalette.textPlaceholder
                    : adminPalette.warning
            }
          >
            {BANNER_STATE_LABEL[state]}
          </Tag>
        ),
      },
      {
        title: '排期',
        dataIndex: 'startsAt',
        width: 190,
        render: (_v, row) => (
          <Space orientation="vertical" size={0}>
            <Typography.Text className="tabular" style={{ fontSize: 11.5 }}>
              起 {formatDateTime(row.startsAt)}
            </Typography.Text>
            <Typography.Text className="tabular" type="secondary" style={{ fontSize: 11.5 }}>
              止 {formatDateTime(row.endsAt)}
            </Typography.Text>
          </Space>
        ),
      },
      {
        title: '开启',
        dataIndex: 'enabled',
        width: 76,
        render: (enabled: boolean, row) => (
          <Switch
            size="small"
            checked={enabled}
            loading={busyId === row.id}
            onChange={(next) => void toggleEnabled(row, next)}
          />
        ),
      },
      {
        title: '',
        width: 92,
        align: 'right',
        render: (_v, row) => (
          <Space size={2}>
            <Tooltip title="编辑">
              <Button
                type="text"
                size="small"
                icon={<EditOutlined />}
                onClick={() => setEditing(row)}
              />
            </Tooltip>
            <Popconfirm
              title="删除这条？"
              description="删除后不再展示，且不可恢复。只想临时下线请用开关。"
              okText="删除"
              okButtonProps={{ danger: true }}
              onConfirm={() => void remove(row)}
            >
              <Button type="text" size="small" danger icon={<DeleteOutlined />} />
            </Popconfirm>
          </Space>
        ),
      },
    ],
    // toggleEnabled / remove 都只依赖 reload 与 message，随 data 一起重算即可
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [busyId, data],
  );

  return (
    <Space orientation="vertical" size={14} style={{ width: '100%' }}>
      <Card variant="borderless" size="small">
        <Space size={12} wrap style={{ justifyContent: 'space-between', width: '100%' }}>
          <Space size={12} wrap>
            <Segmented<BannerSlot>
              value={slot}
              onChange={(v) => setSlot(v)}
              options={[
                { label: BANNER_SLOT_LABEL.notice, value: 'notice' },
                { label: BANNER_SLOT_LABEL.promo, value: 'promo' },
              ]}
            />
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {BANNER_SLOT_DESCRIPTION[slot]}
            </Typography.Text>
          </Space>
          <Space size={8}>
            <Button icon={<ReloadOutlined />} size="small" onClick={reload}>
              刷新
            </Button>
            <Button
              type="primary"
              size="small"
              icon={<PlusOutlined />}
              onClick={() => setEditing('new')}
            >
              新增
            </Button>
          </Space>
        </Space>
      </Card>

      {error && <Alert type="error" showIcon title="读取失败" description={error} />}

      <Card variant="borderless" size="small" styles={{ body: { padding: 0 } }}>
        <Table<AdminBanner>
          rowKey="id"
          size="small"
          loading={loading}
          dataSource={data ?? []}
          columns={columns}
          pagination={false}
          locale={{
            emptyText: (
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description={
                  slot === 'notice'
                    ? '还没有公告。首页顶部现在什么都不显示。'
                    : '还没有广告位。首页不会出现推广区。'
                }
              />
            ),
          }}
        />
      </Card>

      <BannerEditor
        target={editing}
        defaultSlot={slot}
        onClose={() => setEditing(null)}
        onSaved={() => {
          setEditing(null);
          reload();
        }}
      />
    </Space>
  );
}

/* ── 编辑抽屉 ── */

/**
 * 一个受控的草稿态。
 *
 * 为什么不在抽屉里做一个 antd Form 然后 submit：
 * 这里字段少但**相互依赖**（format 决定要不要图片、有没有正文），
 * 用 Form 的校验规则去表达「图片形态必须有图」会写成跨字段 validator，
 * 反而比一个普通的 state + 明确的条件渲染更难读。
 * 真正的跨字段校验在服务端做，前端只负责不让用户走进死路。
 */
interface Draft {
  slot: BannerSlot;
  format: BannerFormat;
  tone: BannerTone;
  body: string;
  imageUrl: string | null;
  imageAlt: string | null;
  linkUrl: string | null;
  linkExternal: boolean;
  sortOrder: number;
  enabled: boolean;
  startsAt: string | null;
  endsAt: string | null;
}

function toDraft(target: AdminBanner | 'new', defaultSlot: BannerSlot): Draft {
  if (target === 'new') {
    return {
      slot: defaultSlot,
      format: 'text',
      tone: 'info',
      body: '',
      imageUrl: null,
      imageAlt: null,
      linkUrl: null,
      linkExternal: false,
      sortOrder: 0,
      enabled: true,
      startsAt: null,
      endsAt: null,
    };
  }
  return {
    slot: target.slot,
    format: target.format,
    tone: target.tone,
    body: target.body,
    imageUrl: target.imageUrl,
    imageAlt: target.imageAlt,
    linkUrl: target.linkUrl,
    linkExternal: target.linkExternal,
    sortOrder: target.sortOrder,
    enabled: target.enabled,
    startsAt: target.startsAt,
    endsAt: target.endsAt,
  };
}

function BannerEditor({
  target,
  defaultSlot,
  onClose,
  onSaved,
}: {
  target: AdminBanner | 'new' | null;
  defaultSlot: BannerSlot;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { message } = AntdApp.useApp();
  const [draft, setDraft] = useState<Draft>(() => toDraft('new', defaultSlot));
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [fileList, setFileList] = useState<UploadFile[]>([]);

  /**
   * 打开抽屉时把目标记录灌进草稿。
   *
   * 依赖 target 的**身份**而不是整个对象：每次列表刷新都会产生新的
   * 对象引用，如果用 [target] 做依赖，后台刷新一次就会把用户正在改的
   * 内容冲回原值——那种「打字打到一半被重置」的体验是最伤人的一类 bug。
   */
  const targetId = target === 'new' ? '__new__' : target?.id ?? null;
  const open = target !== null;

  useEffect(() => {
    if (!target) return;
    setDraft(toDraft(target, defaultSlot));
    setFileList([]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetId, defaultSlot]);

  const patch = (next: Partial<Draft>) => setDraft((prev) => ({ ...prev, ...next }));

  const uploadProps = {
    accept: BANNER_IMAGE_MIME_TYPES.join(','),
    maxCount: 1,
    fileList,
    showUploadList: true,
    beforeUpload: (file: File) => {
      /**
       * 前端先挡一次体积：让用户等 10 秒拿到一个 413 是最没必要的等待。
       * 但真正的把关在服务端——前端的限制永远是提示，不是策略。
       */
      if (file.size > BANNER_IMAGE_MAX_BYTES) {
        message.error(`图片不能超过 ${Math.round(BANNER_IMAGE_MAX_BYTES / 1024)} KB`);
        return Upload.LIST_IGNORE;
      }
      if (!(BANNER_IMAGE_MIME_TYPES as readonly string[]).includes(file.type)) {
        message.error(`只支持 ${BANNER_IMAGE_MIME_TYPES.join(' / ')}`);
        return Upload.LIST_IGNORE;
      }

      setUploading(true);
      void adminApi
        .uploadBannerImage(file)
        .then((result) => {
          patch({
            imageUrl: result.url,
            // 传完图自动切到图片形态：传了图却还停在纯文字，是最常见的一次困惑
            format: 'image',
          });
          setFileList([
            /**
             * uid 用文件名+时间戳：RcFile 上有 uid，但 beforeUpload 的
             * 形参类型在某些 antd 版本里退化成 File（没有 uid），
             * 依赖它会在升级时突然报类型错。这里自己造一个稳定键。
             */
            { uid: `${file.name}-${file.lastModified}`, name: file.name, status: 'done', url: result.url },
          ]);
          message.success('图片已上传');
        })
        .catch((err) => {
          message.error(friendlyError(err));
          setFileList([]);
        })
        .finally(() => setUploading(false));

      // 返回 false 阻止 antd 自己发请求：上传由我们接管
      return false;
    },
    onRemove: () => {
      patch({ imageUrl: null });
      setFileList([]);
      return true;
    },
  };

  const save = async () => {
    setSaving(true);
    try {
      const payload: UpsertBannerInput = {
        slot: draft.slot,
        format: draft.format,
        tone: draft.tone,
        body: draft.body,
        imageUrl: draft.imageUrl,
        imageAlt: draft.imageAlt,
        linkUrl: draft.linkUrl,
        linkExternal: draft.linkExternal,
        sortOrder: draft.sortOrder,
        enabled: draft.enabled,
        startsAt: draft.startsAt,
        endsAt: draft.endsAt,
      };

      if (target === 'new') {
        await adminApi.createBanner(payload);
        message.success('已创建');
      } else if (target) {
        await adminApi.updateBanner(target.id, payload);
        message.success('已保存');
      }
      onSaved();
    } catch (err) {
      // 服务端的文案是给人照着改的（"结束时间必须晚于开始时间"），原样透出
      message.error(friendlyError(err));
    } finally {
      setSaving(false);
    }
  };

  const isImage = draft.format === 'image';

  return (
    <Drawer
      open={open}
      onClose={onClose}
      /**
       * 用 `size` 而不是 `width`：antd 6 起 `width` 已弃用（控制台会每开一次抽屉
       * 就警告一次）。项目里另外两个抽屉还在用 width，但新代码不该再引入这行警告
       * ——那种「每次操作都报一条已知警告」的日志，最后会训练所有人忽略控制台。
       */
      size="large"
      destroyOnHidden
      title={target === 'new' ? '新增公告' : '编辑公告'}
      extra={
        <Space>
          <Button onClick={onClose}>取消</Button>
          <Button type="primary" loading={saving} onClick={() => void save()}>
            保存
          </Button>
        </Space>
      }
    >
      <Form layout="vertical" requiredMark={false}>
        {/* ── 位置与基调 ── */}
        <Form.Item label="展示位置" style={{ marginBottom: 14 }}>
          <Radio.Group
            value={draft.slot}
            onChange={(e) => patch({ slot: e.target.value as BannerSlot })}
            optionType="button"
            buttonStyle="solid"
            options={[
              { label: BANNER_SLOT_LABEL.notice, value: 'notice' },
              { label: BANNER_SLOT_LABEL.promo, value: 'promo' },
            ]}
          />
          <Typography.Paragraph type="secondary" style={{ fontSize: 12, margin: '6px 0 0' }}>
            {BANNER_SLOT_DESCRIPTION[draft.slot]}
          </Typography.Paragraph>
        </Form.Item>

        <Form.Item label="内容形态" style={{ marginBottom: 14 }}>
          <Segmented<BannerFormat>
            value={draft.format}
            onChange={(v) => patch({ format: v })}
            options={[
              { label: BANNER_FORMAT_LABEL.text, value: 'text' },
              { label: BANNER_FORMAT_LABEL.html, value: 'html' },
              { label: BANNER_FORMAT_LABEL.image, value: 'image' },
            ]}
          />
        </Form.Item>

        {/*
          图片形态才显示上传区。
          其它形态下藏起来而不是禁用：一个灰着的上传框会让人以为
          「这里本来该传图，只是现在不能」，而实际是「这个形态不用图」。
        */}
        {isImage && (
          <Form.Item
            label="图片"
            required
            style={{ marginBottom: 14 }}
            extra={
              <span style={{ fontSize: 11.5 }}>
                支持 {BANNER_IMAGE_MIME_TYPES.map((m) => m.replace('image/', '')).join(' / ')}，
                不超过 {Math.round(BANNER_IMAGE_MAX_BYTES / 1024)} KB。
                建议宽度 1200px 以内。SVG 不支持（可执行文档，会被拒绝）。
              </span>
            }
          >
            <Space orientation="vertical" size={8} style={{ width: '100%' }}>
              <Upload {...uploadProps}>
                <Button icon={<PictureOutlined />} loading={uploading}>
                  {draft.imageUrl ? '重新上传' : '选择图片'}
                </Button>
              </Upload>

              {/* 也允许直接粘一个外链：运营手上已经有图床时不必再传一遍 */}
              <Input
                placeholder="或直接填写图片地址（https://…）"
                value={draft.imageUrl?.startsWith('/api/') ? '' : (draft.imageUrl ?? '')}
                onChange={(e) => patch({ imageUrl: e.target.value.trim() || null })}
                allowClear
              />

              {draft.imageUrl && (
                <Image
                  src={draft.imageUrl}
                  alt={draft.imageAlt ?? '预览'}
                  style={{ maxHeight: 120, borderRadius: 6, objectFit: 'contain' }}
                />
              )}

              <Input
                placeholder="图片替代文本：读屏软件会读它，图片加载失败时它也顶上"
                value={draft.imageAlt ?? ''}
                onChange={(e) => patch({ imageAlt: e.target.value || null })}
                maxLength={200}
                /**
                 * 加一行说明，与下面的「图片下方说明」区分开。
                 *
                 * 这两个框长一样、位置相邻，不解释的话运营会把可见的文案
                 * 填进替代文本（它在页面上一个字都不会显示），
                 * 然后以为「保存没生效」。
                 */
                addonBefore="无障碍"
              />
            </Space>
          </Form.Item>
        )}

        {/* ── 正文 ── */}
        <Form.Item
          label={isImage ? '图片下方说明（会显示在图上，可留空）' : '正文'}
          required={!isImage}
          style={{ marginBottom: 14 }}
          extra={
            draft.format === 'html' ? (
              <span style={{ fontSize: 11.5 }}>
                支持加粗、斜体、链接、列表、标题等常用标签。
                脚本、样式、iframe、事件属性会被服务端自动剔除——保存的就是最终上线的样子。
              </span>
            ) : draft.format === 'text' ? (
              <span style={{ fontSize: 11.5 }}>纯文本，换行会被保留，标签不会被解析。</span>
            ) : null
          }
        >
          <Input.TextArea
            value={draft.body}
            onChange={(e) => patch({ body: e.target.value })}
            placeholder={
              draft.format === 'html'
                ? '例：<p>今晚 22:00–23:00 <strong>计划维护</strong>，期间传输可能中断。</p>'
                : draft.slot === 'notice'
                  ? '例：今晚 22:00–23:00 计划维护，期间传输可能中断。'
                  : '例：团队扩容 8 折，本月 31 日截止。'
            }
            autoSize={{ minRows: draft.format === 'html' ? 4 : 2, maxRows: 10 }}
            maxLength={4000}
            showCount
            style={draft.format === 'html' ? { fontFamily: 'monospace', fontSize: 12.5 } : undefined}
          />
        </Form.Item>

        {/* html 形态给一个即时预览：写标签的人需要看到渲染结果才知道对不对 */}
        {draft.format === 'html' && draft.body && (
          <Form.Item label="渲染预览（保存后的效果以此为准）" style={{ marginBottom: 14 }}>
            <div
              style={{
                border: `1px solid ${adminPalette.borderDecorative}`,
                borderRadius: 8,
                padding: '10px 12px',
                background: adminPalette.bgSubtle,
                fontSize: 12.5,
                lineHeight: 1.7,
                maxHeight: 200,
                overflow: 'auto',
              }}
            >
              {/*
                后台预览直接注入原文，而服务端会再净化一次。
                所以这里的预览可能比上线结果"多一点东西"（比如被削掉的标签仍显示效果）。
                这是刻意的：预览的价值是「看到大致排版」，不是「验证净化规则」——
                要验证净化，保存后看前台即可。
              */}
              <div dangerouslySetInnerHTML={{ __html: stripForPreview(draft.body) }} />
            </div>
          </Form.Item>
        )}

        <Divider style={{ margin: '4px 0 16px' }} />

        {/* ── 链接 ── */}
        <Form.Item
          label="点击跳转（可留空）"
          style={{ marginBottom: 14 }}
          extra={
            <span style={{ fontSize: 11.5 }}>
              站内路径填 <code>/settings</code> 这种；外链必须带 https://
            </span>
          }
        >
          <Input
            placeholder="https://… 或 /settings"
            value={draft.linkUrl ?? ''}
            onChange={(e) => {
              const next = e.target.value.trim() || null;
              /**
               * 改链接时同时推断「在哪个标签打开」。
               *
               * 必须在这里做，而不是只靠服务端推断：保存时前端会把
               * `linkExternal` 一并发上去（它是表单里的显式值），
               * 服务端收到的就是 false 而不是 undefined，推断便无从生效。
               * 结果是外链在当前标签打开，把用户甩出站点。
               */
              patch({
                linkUrl: next,
                linkExternal: next !== null && !next.startsWith('/'),
              });
            }}
            allowClear
          />
        </Form.Item>

        {draft.linkUrl && (
          <Form.Item label="打开方式" style={{ marginBottom: 14 }}>
            <Radio.Group
              value={draft.linkExternal ? 'blank' : 'self'}
              onChange={(e) => patch({ linkExternal: e.target.value === 'blank' })}
            >
              <Radio.Button value="self">当前标签打开（站内推荐）</Radio.Button>
              <Radio.Button value="blank">新标签打开（外链推荐）</Radio.Button>
            </Radio.Group>
          </Form.Item>
        )}

        <Divider style={{ margin: '4px 0 16px' }} />

        {/* ── 排期与状态 ── */}
        <Form.Item label="展示排期（可留空 = 长期有效）" style={{ marginBottom: 14 }}>
          <Space size={8} wrap>
            <DatePicker
              showTime
              placeholder="开始时间"
              value={draft.startsAt ? dayjs(draft.startsAt) : null}
              onChange={(v) => patch({ startsAt: v ? v.toISOString() : null })}
              style={{ width: 210 }}
            />
            <span style={{ color: adminPalette.textPlaceholder }}>→</span>
            <DatePicker
              showTime
              placeholder="结束时间"
              value={draft.endsAt ? dayjs(draft.endsAt) : null}
              onChange={(v) => patch({ endsAt: v ? v.toISOString() : null })}
              style={{ width: 210 }}
            />
          </Space>
        </Form.Item>

        <Form.Item label="排序（小的在前）" style={{ marginBottom: 14 }}>
          <InputNumber
            value={draft.sortOrder}
            onChange={(v) => patch({ sortOrder: v ?? 0 })}
            min={-9999}
            max={9999}
            style={{ width: 130 }}
          />
        </Form.Item>

        <Form.Item label="上线开关" style={{ marginBottom: 0 }}>
          <Space size={10}>
            <Switch
              checked={draft.enabled}
              onChange={(v) => patch({ enabled: v })}
            />
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {draft.enabled
                ? '已开启：排期内会展示在首页'
                : '已停用：无论排期如何都不会展示'}
            </Typography.Text>
          </Space>
        </Form.Item>
      </Form>
    </Drawer>
  );
}

/**
 * 预览用的轻度清洗：**只**删掉 script/style 这类会把整页搞乱的东西，
 * 不做完整白名单（那是服务端的事）。
 *
 * 为什么预览不做完整净化：这里只是给运营看排版，完整净化一次会让
 * 「保存后到底变成什么样」多出一个中间态，反而更难对齐预期。
 */
function stripForPreview(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
}
