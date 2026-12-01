# Code Cracker

Trò chơi đoán mật mã bằng tiếng Việt, hỗ trợ chơi đơn và đối kháng thời gian thực qua Socket.IO.

## Chạy trên máy

Cần Node.js 22 trở lên và npm. Dùng phiên bản trong [`.node-version`](.node-version) để chạy cùng runtime với CI.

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

Người vào hàng đợi ghép ngẫu nhiên đầu tiên là chủ phòng. Trong PermuRush, chủ phòng có thể bấm **Bắt đầu** khi có từ 2 đến 4 người hoặc chờ thêm người ghép vào. Decoder 4D và HighLow Clash bắt đầu khi có đủ 2 người và chủ phòng xác nhận. Chủ phòng có thể chọn **Mời rời** trong sảnh. Phiên bị mời rời không thể dùng lại mã của phòng đó.

Khi mất kết nối hoặc tải lại tab trong vòng 30 giây, người chơi có thể trở lại phòng với cùng danh tính và lịch sử. Đồng hồ lượt tạm dừng khi có người mất kết nối, rồi tiếp tục với thời gian còn lại sau khi mọi người trở về. Token phiên được lưu riêng trong sessionStorage của tab. Trong PermuRush, nếu người chơi chủ động thoát hoặc hết thời gian kết nối lại, những người còn lại tiếp tục ván nếu còn ít nhất hai người. Khi chỉ còn một người, phòng quay về sảnh để mời thêm bạn. Nếu chủ phòng rời một phòng còn hoạt động, quyền chủ phòng được chuyển cho một người còn lại. Trong một trận Decoder hoặc HighLow, trận sẽ đóng nếu một trong hai người rời hoặc hết thời gian kết nối lại.

Khôi phục phiên áp dụng cho phòng đối kháng. Trong các ván PermuRush kéo dài, bảng giữ 480 dự đoán gần nhất và vẫn hiển thị tổng số dự đoán của ván. Ván chơi đơn vẫn kết thúc khi ngắt kết nối. Tắt máy chủ sẽ mất toàn bộ trạng thái. Thiết bị thật vẫn cần được kiểm tra riêng cho bàn phím số và việc hệ điều hành đưa trình duyệt vào nền.

## Kiểm thử trình duyệt

Chạy `npm run test:e2e` để kiểm tra bốn người chơi trong các tab Chromium headless, gồm tải lại trang, mất kết nối tạm, khôi phục lịch sử, điểm thắng, chơi lại cùng mã phòng và kết nối qua WebSocket lẫn polling. Các màn hình chính được kiểm tra tự động bằng axe. Có thể đặt `CHROME_PATH` nếu Chrome được cài ở vị trí khác với mặc định của hệ điều hành.

Chạy `npm run test:staging` với Chrome và OpenSSL để lặp lại kiểm thử qua reverse proxy HTTPS cục bộ. Lệnh khởi chạy entry point production, tạo chứng chỉ thử trong thư mục tạm và xác minh `/health`. Trên GitHub Actions, workflow Release checks chạy thêm `npm audit --omit=dev` trên bản cài sạch.

## Triển khai trên Render

| Thiết lập | Giá trị |
| --- | --- |
| Runtime | Node.js theo `.node-version` |
| Build Command | `npm ci --omit=dev` |
| Start Command | `npm start` |
| Health Check Path | `/health` |
| Host và cổng | `HOST=0.0.0.0`, cổng do Render cung cấp qua `PORT` |
| Số tiến trình | 1 |

- Nếu dashboard đã đặt `NODE_VERSION`, đồng bộ giá trị với `.node-version`. Render cung cấp `RENDER_EXTERNAL_URL` để server kiểm tra origin của Socket.IO. Khi có domain riêng, đặt `CORS_ORIGIN` thành danh sách origin HTTPS cần phục vụ, phân cách bằng dấu phẩy và gồm cả URL Render nếu vẫn dùng URL đó.
- Mặc định giới hạn theo IP kết nối trực tiếp. Chỉ cấu hình `TRUST_PROXY` bằng địa chỉ hoặc CIDR của proxy đã xác minh, và bảo đảm proxy kiểm soát các header chuyển tiếp. Với Render, kiểm tra cấu hình ingress của dịch vụ trước khi bật. Nếu chưa cấu hình, nhiều người có thể dùng chung hạn mức 50 kết nối của IP proxy.
- Với proxy riêng, chuyển tiếp đường dẫn `/socket.io/`, hỗ trợ WebSocket upgrade và đặt timeout chờ dài hơn heartbeat mặc định của Socket.IO là 45 giây. Dùng HTTPS ở biên.
- Chạy kiểm thử trên bản staging có quyền truy cập giới hạn. Đối chiếu `revision` từ `/health` với SHA dự định phát hành. Tạo phòng, gửi link cho người chơi ở mạng khác, chơi một ván, kiểm tra tải lại trang và chơi lại. Thử cả WebSocket lẫn polling, Safari iPhone và Chrome Android. Dùng `CODECRACKER_TEST_URL` với bộ E2E đầy đủ trên staging riêng vì bộ này tạo phòng ghép ngẫu nhiên.
- Trước khi chuyển bản public, lưu lại SHA và cấu hình của bản hoạt động gần nhất. Nếu health probe lặp lại thất bại hoặc thao tác tạo/vào phòng hay khôi phục phiên bị lỗi, dùng **Rollback** trong lịch sử deploy Render. Kiểm tra lại `/health` và chơi qua hai tab sau rollback. Việc deploy hoặc rollback có thể làm mất các phòng đang lưu trong RAM.

[Web Services trên Render](https://render.com/docs/web-services) · [WebSocket trên Render](https://render.com/docs/websocket) · [Rollback trên Render](https://render.com/docs/rollbacks) · [Socket.IO sau reverse proxy](https://socket.io/docs/v4/reverse-proxy/)
