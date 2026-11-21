package desktop

// 群聊管理（六期增量）在 GUI 服务层的绑定面：踢人、转让群主、群公告、@提及。
// 编排逻辑在 internal/chatroom（两端共用），这里只留一行委托与测试用的
// 私有分发入口——方法名与搬移前一致，bindings 兼容。

import (
	"github.com/yankdrop/client/internal/chat"
)

// resolveMentions 从正文里解析 @提及（chatroom 实现；测试直接调用）。
func (s *Service) resolveMentions(r chat.Room, text string) []string {
	return s.rooms.ResolveMentions(r, text)
}

// maybeNotifyMention 群消息 @ 了我 → 弹一条 toast 提示（测试直接调用）。
func (s *Service) maybeNotifyMention(m chat.Message) {
	s.rooms.NotifyMention(m)
}

// syncRoomRoster 主机把当前名册（连同群公告）重发给所有在线成员。
func (s *Service) syncRoomRoster(r chat.Room) { s.rooms.SyncRoster(r) }

// ChatKickMember 把一位成员移出群聊（仅群主）。
func (s *Service) ChatKickMember(roomID, memberFP string) (*RoomDTO, error) {
	dto, err := s.rooms.KickMember(roomID, memberFP)
	if err != nil {
		return nil, errCodeDetail(ErrCodeChatInvalid, err.Error())
	}
	return dto, nil
}

// onGroupKick 处理 gkick（被踢者侧）。
func (s *Service) onGroupKick(fp string, f chat.Frame) error {
	return s.rooms.HandleKick(fp, f)
}

// ChatTransferOwner 把群主转让给一位成员（仅群主）。
func (s *Service) ChatTransferOwner(roomID, newHostFP string) (*RoomDTO, error) {
	dto, err := s.rooms.TransferOwner(roomID, newHostFP)
	if err != nil {
		return nil, errCodeDetail(ErrCodeChatInvalid, err.Error())
	}
	return dto, nil
}

// onGroupOwner 处理 gowner（成员侧）。
func (s *Service) onGroupOwner(fp string, f chat.Frame) error {
	return s.rooms.HandleOwner(fp, f)
}

// ChatSetRoomNotice 设置群公告（仅群主）。
func (s *Service) ChatSetRoomNotice(roomID, notice string) (*RoomDTO, error) {
	dto, err := s.rooms.SetRoomNotice(roomID, notice)
	if err != nil {
		return nil, errCodeDetail(ErrCodeChatInvalid, err.Error())
	}
	return dto, nil
}
