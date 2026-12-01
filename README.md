# Code Cracker

Trò chơi đoán mật mã bằng tiếng Việt, hỗ trợ chơi đơn và đối kháng thời gian thực qua Socket.IO.

## Chạy trên máy

Cần Node.js 22 trở lên và npm.

    npm ci
    npm start

Mở http://localhost:3000. Để thử đối kháng, mở thêm một tab hoặc một cửa sổ trình duyệt. Để chơi qua cùng mạng nội bộ, dùng địa chỉ IP của máy chạy server cùng cổng đang mở. Có thể đặt biến môi trường PORT để đổi cổng.

## Chế độ chơi

| Chế độ | Chơi đơn | Đối kháng |
| --- | --- | --- |
| Decoder 4D | 4 lượt đoán mã 4 chữ số | 2 người, tối đa 4 vòng |
| HighLow Clash | 15 lượt, được báo mã cao hơn hay thấp hơn dự đoán | 2 người, tối đa 15 vòng |
| PermuRush | 99 lượt đoán hoán vị của các số 1–5 | Phòng riêng hoặc ghép ngẫu nhiên 2–4 người. Ai đoán đúng trước thắng |

Đối kháng có 30 giây mỗi lượt. Với Decoder 4D và HighLow Clash, mỗi người đặt mật mã cho đối thủ và kết quả được chốt cuối vòng. Phòng hết hạn sau 15 phút không có hoạt động.

## Kiểm thử

    npm test

Bộ kiểm thử chạy server cục bộ trên cổng tạm và dùng các client Socket.IO thật. Khi triển khai, dùng một tiến trình Node.js và bảo đảm proxy chuyển tiếp kết nối WebSocket. Trạng thái trận, phòng, tên và điểm thắng nằm trong bộ nhớ tiến trình. Khởi động lại sẽ kết thúc các phiên đang chạy.

## Chơi nhiều ván với bạn bè

Nhập tên hiển thị tối đa 20 ký tự ở menu. Trong sảnh phòng riêng, dùng **Sao chép mã** hoặc **Sao chép link mời**. Link điền sẵn mã phòng để bạn bè bấm **Vào phòng**. Hãy mở trò chơi bằng địa chỉ mà bạn bè cũng truy cập được trước khi sao chép link.

Sau trận, mỗi người chọn **Về sảnh cùng phòng** khi đã xem xong kết quả. Chủ phòng có thể bắt đầu ván tiếp theo hoặc đổi chế độ khi tất cả người còn trong phòng đã về sảnh. Decoder và HighLow giới hạn hai người. PermuRush hỗ trợ tối đa bốn người. Điểm thắng được tính riêng cho mỗi phòng và được giữ khi chơi lại cùng phòng. Hòa không cộng ván thắng.

Ghép ngẫu nhiên PermuRush tự bắt đầu khi có đủ 4 người. Người vào hàng đợi đầu tiên là chủ phòng. Chủ phòng có thể chọn **Mời rời** trong sảnh hoặc ngay trên danh sách lượt trong ván PermuRush. Phiên bị mời rời không thể dùng lại mã của phòng đó.

Khi mất kết nối hoặc tải lại tab trong vòng 30 giây, người chơi có thể trở lại phòng với cùng danh tính và lịch sử. Đồng hồ lượt tạm dừng khi có người mất kết nối, rồi tiếp tục với thời gian còn lại sau khi mọi người trở về. Token phiên được lưu riêng trong sessionStorage của tab. Trong PermuRush, nếu người chơi chủ động thoát hoặc hết thời gian kết nối lại, những người còn lại tiếp tục ván nếu còn ít nhất hai người. Khi chỉ còn một người, phòng quay về sảnh để mời thêm bạn. Nếu chủ phòng rời một phòng còn hoạt động, quyền chủ phòng được chuyển cho một người còn lại. Trong một trận Decoder hoặc HighLow, trận sẽ đóng nếu một trong hai người rời hoặc hết thời gian kết nối lại.

Khôi phục phiên áp dụng cho phòng đối kháng. Ván chơi đơn vẫn kết thúc khi ngắt kết nối. Tắt máy chủ sẽ mất toàn bộ trạng thái. Thiết bị thật vẫn cần được kiểm tra riêng cho bàn phím số và việc hệ điều hành đưa trình duyệt vào nền.

## Kiểm thử trình duyệt

Chạy `npm run test:e2e` để kiểm tra bốn trình duyệt qua Chromium headless, gồm tải lại trang, mất kết nối tạm, khôi phục lịch sử, tên hiển thị, điểm thắng và chơi lại cùng mã phòng. Script mặc định dùng Chrome tại `C:/Program Files/Google/Chrome/Application/chrome.exe`. Có thể đặt `CHROME_PATH` nếu trình duyệt được cài ở nơi khác. Công cụ tạo hồ sơ tạm riêng và dọn sau khi hoàn thành.
