# Thiết kế Code Cracker

## Định hướng

Code Cracker mở đầu bằng một ván mẫu. Người chơi chọn chế độ và thấy ngay cùng một cơ chế được thể hiện qua bảng số, gợi ý và luật tương ứng. Năm màn hình dùng cùng một ngôn ngữ thị giác của bảng phím giải đố.

Ở màn hình rộng, tiêu đề và ván mẫu nằm cạnh nhau. Trên điện thoại, phần chọn chế độ và nút chơi xuất hiện trước ván mẫu, để người chơi có thể vào trận ngay. Trong trận, lịch sử dự đoán đứng cạnh ô nhập ở màn hình rộng và xếp dọc ở màn hình nhỏ.

Trên màn hình hẹp, sảnh xếp thao tác ghép trận và tạo phòng thành các hàng toàn chiều rộng. Mỗi bảng đoán hiện sẵn tối đa bốn lượt và chỉ cuộn từ lượt thứ năm. Bảng ưu tiên lượt mới nhất khi người chơi đang ở cuối lịch sử. Trang dùng bàn phím số của thiết bị cho đặt mật mã và dự đoán. Trang đưa tiêu điểm vào ô số khi có thể nhập. Khi vùng nhìn thấp và ô dự đoán nhận tiêu điểm, trang cuộn đủ để thấy cả ô nhập và nút gửi. Nếu trình duyệt chờ thêm thao tác của người chơi, chạm vào dãy ô số để mở bàn phím.

## Màu sắc và chữ

| Vai trò | Màu |
| --- | --- |
| Nền trang | `#edf5ef` |
| Nội dung chính | `#152e25` |
| Bảng mẫu | `#183a2d` |
| Hành động chính | `#245d43` |
| Đúng vị trí | `#bceccb` |
| Sai vị trí | `#f7df9c` |
| Tín hiệu thấp hơn và kết quả thua | `#f6c49d` |

Bricolage Grotesque dùng cho tiêu đề và nhãn. Các chữ số và mã phòng dùng chữ đơn cách để dễ so từng vị trí. Hai tệp WOFF2 được lưu cục bộ cho bộ ký tự Latin và tiếng Việt. Giấy phép SIL Open Font License nằm trong `public/fonts/OFL-Bricolage.txt`.

## Tương tác

- Gửi mã phòng, mật mã và dự đoán qua biểu mẫu HTML. Các trường có nhãn và báo lỗi tại chỗ.
- Chỉ dùng chuyển động ngắn khi một hàng dự đoán xuất hiện. Tắt chuyển động khi thiết bị yêu cầu giảm chuyển động.
- Gợi ý trên bảng có ký hiệu hoặc chữ ngoài màu sắc. Trạng thái kết nối và lý do ván đóng dùng hai thông báo riêng.
- URL có thể lưu chế độ đã chọn. Mật mã, lượt và trạng thái phòng thuộc phiên chơi.

## Logo

Logo gồm hai chữ C lồng nhau và một ô vàng tượng trưng cho manh mối, dùng xanh rừng của giao diện. Bản PNG nền trong suốt đặt tại public/brand/codecracker-logo.png. Biểu tượng tab dùng bản SVG gọn, kèm PNG 180×180 cho màn hình chính điện thoại.

## Phiên chơi nhóm

Menu có tên hiển thị được lưu trên trình duyệt. Sảnh hiển thị tên, số ván thắng và trạng thái kết nối. Chủ phòng đổi chế độ trong sảnh, server kiểm tra giới hạn người. Màn kết quả có nút về sảnh giữ nguyên mã phòng. Khi mất kết nối, đồng hồ dừng và vùng thao tác hiển thị trạng thái chờ. Khi phục hồi, lịch sử được dựng lại từ server và chỉ chứa thông tin người chơi được phép xem.
