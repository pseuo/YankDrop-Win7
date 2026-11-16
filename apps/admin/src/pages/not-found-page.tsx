import { Button, Empty, Space, Typography } from 'antd';
import { useNavigate } from 'react-router-dom';

export function NotFoundPage() {
  const navigate = useNavigate();
  return (
    <Empty
      image={Empty.PRESENTED_IMAGE_SIMPLE}
      description={
        <Space orientation="vertical" size={4}>
          <Typography.Text strong>页面不存在</Typography.Text>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            这个地址没有对应的后台功能，可能是链接过期或手误。
          </Typography.Text>
        </Space>
      }
    >
      <Button type="primary" onClick={() => navigate('/')}>
        回到看板
      </Button>
    </Empty>
  );
}
