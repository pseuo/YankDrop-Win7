import { useEffect, useState } from 'react';
import {
  Alert,
  App as AntdApp,
  Button,
  Card,
  Checkbox,
  Descriptions,
  Input,
  Select,
  Space,
  Tag,
  Typography,
} from 'antd';
import { CloudServerOutlined, SaveOutlined, ThunderboltOutlined } from '@ant-design/icons';
import type { AdminStorageView, StorageProviderId, StorageTestResult, UpdateStorageSettingInput } from '@yankdrop/shared';
import { adminApi, friendlyError } from '@/lib/api';
import { useQuery } from '@/lib/use-query';
import { formatDateTime } from '@/lib/format';

/**
 * 对象存储配置页。
 *
 * 职责只有一个：决定「中转文件落在哪」。默认跟随部署配置（环境变量，
 * 未配置 S3 时是服务器本地磁盘）；这里保存之后，**新传输**立即走新存储。
 *
 * 为什么不需要「迁移数据」：每条传输在建单时盖了存储快照（无密钥），
 * 在途与已完成传输的上传 / 下载 / 清理按快照路由回原存储——
 * 切换存储不断链，也不需要搬运任何字节（见 Transfer.storageRef）。
 *
 * 密钥不回显：读取只给「是否已配置」。留空保存 = 保持不变。
 */
const PROVIDER_CHOICES: Array<{ value: 'local' | StorageProviderId; label: string }> = [
  { value: 'local', label: '服务器本地磁盘（默认）' },
  { value: 'aliyun-oss', label: '阿里云 OSS' },
  { value: 'tencent-cos', label: '腾讯云 COS' },
  { value: 'qiniu', label: '七牛 Kodo' },
  { value: 'amazon', label: '亚马逊 S3' },
  { value: 's3-compatible', label: 'S3 兼容存储（MinIO / 自建）' },
];

const REGION_HINT: Record<StorageProviderId, string> = {
  'aliyun-oss': '如 oss-cn-hangzhou（或 cn-hangzhou）',
  'tencent-cos': '如 ap-guangzhou',
  qiniu: '如 cn-east-1（旧写法 z0/z1/z2 也认）',
  amazon: '如 us-east-1',
  's3-compatible': 'MinIO 默认 us-east-1',
};

interface StorageDraft {
  choice: 'local' | StorageProviderId;
  bucket: string;
  region: string;
  endpoint: string;
  accessKey: string;
  secretKey: string;
  /** true = 显式路径式；false = 按供应商预设（云上虚拟主机式 / 自建路径式） */
  forcePathStyle: boolean;
}

function draftFromView(view: AdminStorageView): StorageDraft {
  const saved = view.saved;
  const active = view.active;
  if (saved) {
    return {
      choice: saved.driver === 'local' ? 'local' : (saved.provider ?? 'aliyun-oss'),
      bucket: saved.bucket ?? '',
      region: saved.region ?? '',
      endpoint: saved.endpoint ?? '',
      accessKey: '',
      secretKey: '',
      forcePathStyle: saved.forcePathStyle === true,
    };
  }
  // 后台没设置过：按当前生效（部署配置）预填，让运维看到 env 给的是什么
  return {
    choice: active.driver === 'local' ? 'local' : (active.provider ?? 's3-compatible'),
    bucket: active.bucket ?? '',
    region: active.region ?? '',
    endpoint: active.endpoint ?? '',
    accessKey: '',
    secretKey: '',
    forcePathStyle: active.forcePathStyle === true,
  };
}

function buildPatch(draft: StorageDraft): UpdateStorageSettingInput {
  if (draft.choice === 'local') return { driver: 'local' };
  const patch: UpdateStorageSettingInput = {
    driver: 's3',
    provider: draft.choice,
    // 空串显式转 null：语义是「清掉，按预设推导」，而不是原样传空串
    bucket: draft.bucket.trim() || null,
    region: draft.region.trim() || null,
    endpoint: draft.endpoint.trim() || null,
    forcePathStyle: draft.forcePathStyle ? true : null,
  };
  // 密钥留空 = 保持不变（服务端合并）；填了才发
  if (draft.accessKey.trim()) patch.accessKey = draft.accessKey.trim();
  if (draft.secretKey) patch.secretKey = draft.secretKey;
  return patch;
}

function draftEquals(a: StorageDraft, b: StorageDraft): boolean {
  return (
    a.choice === b.choice &&
    a.bucket === b.bucket &&
    a.region === b.region &&
    a.endpoint === b.endpoint &&
    a.accessKey === b.accessKey &&
    a.secretKey === b.secretKey &&
    a.forcePathStyle === b.forcePathStyle
  );
}

export function StoragePage() {
  const { message } = AntdApp.useApp();
  const { data, loading, error, reload } = useQuery<AdminStorageView>(() => adminApi.storage(), []);
  const [draft, setDraft] = useState<StorageDraft | null>(null);
  const [initial, setInitial] = useState<StorageDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<StorageTestResult | null>(null);

  useEffect(() => {
    if (!data) return;
    const next = draftFromView(data);
    setDraft(next);
    setInitial(next);
    setTestResult(null);
  }, [data]);

  if (error) {
    return <Alert type="error" showIcon title="存储配置读取失败" description={error} />;
  }
  if (loading || !data || !draft || !initial) {
    return <Card variant="borderless" loading />;
  }

  const isCloud = draft.choice !== 'local';
  const dirty = !draftEquals(draft, initial);
  const secretConfigured = data.saved?.hasSecretKey ?? false;
  const accessKeyConfigured = data.saved?.hasAccessKey ?? false;

  const patch = (p: Partial<StorageDraft>) => setDraft({ ...draft, ...p });

  const save = async () => {
    setSaving(true);
    try {
      await adminApi.updateStorage(buildPatch(draft));
      message.success('已保存：新传输立即走新存储，在途传输不受影响');
      reload();
    } catch (err) {
      message.error(friendlyError(err));
    } finally {
      setSaving(false);
    }
  };

  const test = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const result = await adminApi.testStorage(buildPatch(draft));
      setTestResult(result);
    } catch (err) {
      message.error(friendlyError(err));
    } finally {
      setTesting(false);
    }
  };

  const reset = async () => {
    try {
      await adminApi.resetStorage();
      message.success('已恢复为跟随部署配置');
      reload();
    } catch (err) {
      message.error(friendlyError(err));
    }
  };

  const labelStyle: React.CSSProperties = { display: 'block', marginBottom: 4, fontSize: 12 };

  return (
    <Space orientation="vertical" size={16} style={{ width: '100%' }}>
      {/* ── 当前生效：回答「文件现在到底落在哪」 ── */}
      <Card variant="borderless" size="small">
        <Space size={12} wrap style={{ marginBottom: 12 }}>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            当前生效
          </Typography.Text>
          <Tag
            color={data.active.source === 'backend' ? 'blue' : 'default'}
            icon={<CloudServerOutlined />}
            style={{ marginInlineEnd: 0 }}
          >
            {data.active.source === 'backend' ? '后台配置' : '跟随部署配置（环境变量）'}
          </Tag>
          <Typography.Text strong>
            {data.active.providerLabel ?? (data.active.driver === 's3' ? '对象存储' : '服务器本地磁盘')}
          </Typography.Text>
        </Space>
        <Descriptions
          size="small"
          column={2}
          items={[
            { key: 'bucket', label: 'Bucket', children: data.active.bucket ?? '—' },
            { key: 'endpoint', label: 'Endpoint', children: data.active.endpoint ?? '（SDK 默认寻址）' },
            { key: 'region', label: 'Region', children: data.active.region ?? '—' },
            {
              key: 'updated',
              label: '后台最近修改',
              children: data.saved ? formatDateTime(data.saved.updatedAt) : '从未',
            },
          ]}
        />
      </Card>

      <Card variant="borderless" title="存储位置" size="small">
        <Space orientation="vertical" size={14} style={{ width: '100%', maxWidth: 640 }}>
          <div>
            <Typography.Text style={labelStyle}>存储后端</Typography.Text>
            <Select
              style={{ width: '100%' }}
              value={draft.choice}
              onChange={(v) => patch({ choice: v })}
              options={PROVIDER_CHOICES}
            />
          </div>

          {isCloud && (
            <>
              <div>
                <Typography.Text style={labelStyle}>Bucket</Typography.Text>
                <Input
                  value={draft.bucket}
                  onChange={(e) => patch({ bucket: e.target.value })}
                  placeholder="对象存储上的桶名（需符合平台命名规则）"
                />
              </div>
              <div>
                <Typography.Text style={labelStyle}>Region</Typography.Text>
                <Input
                  value={draft.region}
                  onChange={(e) => patch({ region: e.target.value })}
                  placeholder={draft.choice === 'local' ? undefined : REGION_HINT[draft.choice]}
                />
              </div>
              <div>
                <Typography.Text style={labelStyle}>Endpoint（可留空）</Typography.Text>
                <Input
                  value={draft.endpoint}
                  onChange={(e) => patch({ endpoint: e.target.value })}
                  placeholder={
                    draft.choice === 's3-compatible'
                      ? '必填，如 http://minio.internal:9000'
                      : '留空则按 Region 自动推导（也可填加速域名 / 自定义域名）'
                  }
                />
              </div>
              <div>
                <Typography.Text style={labelStyle}>AccessKey ID</Typography.Text>
                <Input
                  value={draft.accessKey}
                  onChange={(e) => patch({ accessKey: e.target.value })}
                  placeholder={accessKeyConfigured ? '已配置（留空保持不变）' : '平台控制台创建的 AccessKey ID'}
                />
              </div>
              <div>
                <Typography.Text style={labelStyle}>AccessKey Secret</Typography.Text>
                <Input.Password
                  value={draft.secretKey}
                  onChange={(e) => patch({ secretKey: e.target.value })}
                  placeholder={secretConfigured ? '已配置（留空保持不变）' : '平台控制台创建的 AccessKey Secret'}
                  autoComplete="new-password"
                />
                <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', marginTop: 4 }}>
                  密钥保存后不再回显；更换密钥时直接填新值覆盖。
                </Typography.Text>
              </div>
              <Checkbox
                checked={draft.forcePathStyle}
                onChange={(e) => patch({ forcePathStyle: e.target.checked })}
              >
                显式使用路径式寻址（bucket 跟在域名后面）
                <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block' }}>
                  不勾 = 按供应商默认：云上虚拟主机式（bucket.host），MinIO 等自建为路径式。
                </Typography.Text>
              </Checkbox>
            </>
          )}

          <Space size={8} wrap>
            <Button
              icon={<ThunderboltOutlined />}
              loading={testing}
              onClick={test}
              disabled={isCloud && !draft.bucket.trim() && draft.choice !== 'local'}
            >
              测试连接
            </Button>
            <Button type="primary" icon={<SaveOutlined />} loading={saving} onClick={save} disabled={!dirty}>
              保存
            </Button>
            <Button danger disabled={!data.saved} onClick={reset}>
              恢复部署默认
            </Button>
          </Space>

          {testResult && (
            <Alert
              type={testResult.ok ? 'success' : 'error'}
              showIcon
              title={testResult.ok ? '连接成功，桶可读写' : '连接失败'}
              description={
                testResult.ok
                  ? [
                      testResult.resolvedEndpoint ? `Endpoint：${testResult.resolvedEndpoint}` : null,
                      testResult.resolvedRegion ? `Region：${testResult.resolvedRegion}` : null,
                    ]
                      .filter(Boolean)
                      .join('　') || null
                  : testResult.detail
              }
            />
          )}
        </Space>
      </Card>

      <Alert
        type="info"
        showIcon
        title="切换存储只影响新传输"
        description="每条传输在建单时已记录它的分片所在存储：切换后，在途与未过期传输仍按原存储上传 / 下载 / 清理，不会断链；新传输立即落新存储。无需迁移任何数据，也不需要在云控制台配置生命周期规则（过期清理由服务端完成）。"
      />
    </Space>
  );
}
