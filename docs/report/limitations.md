# Giới hạn & Hướng phát triển — WhisperChat Secure

Tài liệu này tổng hợp các giới hạn đã biết của phiên bản hiện tại (`wc-e2ee-v1`), phân tích nguyên nhân mật mã học vì sao giao thức hiện tại chưa đạt *Forward Secrecy* và *Post-Compromise Security*, phác thảo kiến trúc nâng cấp sang **X3DH + Double Ratchet**, lý giải quyết định chưa áp dụng mật mã hậu lượng tử (**PQXDH / PQ3**) và **MLS (RFC 9420)** ở quy mô đồ án, cùng lộ trình phát triển tiếp theo.

---

## 1. Tổng quan giao thức hiện tại (`wc-e2ee-v1`)

Trong phạm vi đồ án (MVP), WhisperChat Secure sử dụng giao thức mã hóa đầu cuối `wc-e2ee-v1` với bộ thuật toán `X25519-HKDFSHA256-A256GCM-Ed25519` trên các thư viện chuẩn (`@noble/curves`, `@noble/ciphers`, `@noble/hashes`):

- Mỗi thiết bị được duyệt giữ hai cặp khóa dài hạn độc lập trong Android Keystore / SecureStore: một cặp **X25519** (thỏa thuận khóa) và một cặp **Ed25519** (ký số).
- Khi gửi một tin nhắn (1-1 hoặc nhóm ≤ 10 thành viên × ≤ 3 thiết bị/người = tối đa 30 thiết bị):
  1. Sinh khóa nội dung ngẫu nhiên $CK \leftarrow \{0,1\}^{256}$ và nonce 12 byte; mã hóa plaintext bằng **AES-256-GCM** với AAD gắn liền `header` và danh sách `recipients`.
  2. Với mỗi thiết bị nhận $i$ trong `roster` hiện tại (bao gồm thiết bị của người gửi để đọc lại lịch sử):
     $$Z_i = \text{X25519}(sk_{\text{sender}}, pk_i)$$
     $$KW_i = \text{HKDF-SHA256}(ikm = Z_i,\ salt = \text{random}(32),\ info = \text{context}_i)$$
     $$\text{wrap}_i = \text{AES-256-GCM}(KW_i,\ nonce_{12},\ CK,\ \text{wrapAAD}_i)$$
  3. Ký toàn bộ phong bì (trừ trường `signature`) bằng khóa ký **Ed25519** của thiết bị gửi.

`wc-e2ee-v1` bảo đảm tính bí mật trước server/MITM và tính toàn vẹn/xác thực nguồn gốc ở từng tin nhắn, nhưng là **giao thức đồ án chưa qua kiểm toán bảo mật độc lập** và dùng **khóa X25519 tĩnh**.

---

## 2. Forward Secrecy (FS) & Post-Compromise Security (PCS)

### 2.1 Định nghĩa

| Thuộc tính | Định nghĩa | Ý nghĩa thực tế khi bị lộ khóa |
|---|---|---|
| **Forward Secrecy (FS)** *(Bảo mật chuyển tiếp)* | Việc lộ khóa bí mật dài hạn (hoặc trạng thái phiên hiện tại) ở thời điểm $t$ **không** cho phép kẻ tấn công giải mã các bản mã đã được gửi trước thời điểm $t$. | Kẻ tấn công thu thập sẵn bản mã trên đường truyền/DB rồi sau này chiếm được điện thoại vẫn **không đọc được lịch sử tin cũ**. |
| **Post-Compromise Security (PCS)** *(Bảo mật hậu xâm phạm / Self-healing)* | Sau khi trạng thái bí mật của một bên bị lộ tại thời điểm $t$, chỉ cần kẻ tấn công không còn kiểm soát chủ động thiết bị, giao thức tự phục hồi tính bí mật cho các tin nhắn sau một lượt trao đổi khóa mới tại thời điểm $t' > t$. | Ngay cả khi kẻ tấn công từng sao chép được trạng thái phiên, chỉ cần hai bên nhắn qua lại một lượt mới là kẻ tấn công **mất khả năng đọc tin tương lai**. |

### 2.2 Vì sao `wc-e2ee-v1` (khóa tĩnh) chưa có FS và PCS?

Mặc dù `wc-e2ee-v1` sinh mới khóa nội dung $CK$, `salt` (32 byte) và `nonce` (12 byte) cho mỗi tin nhắn, lớp bọc khóa `wrap_i` vẫn dựa trực tiếp vào bí mật chung tĩnh:

$$Z_i = \text{X25519}(sk_{\text{sender}},\ pk_{\text{recipient}}) = \text{X25519}(sk_{\text{recipient}},\ pk_{\text{sender}})$$

Tất cả các thành phần còn lại (`salt`, `context`, `nonce`, `wrapAAD`, `rosterHash`) đều nằm công khai trong phong bì JSON lưu trên server. Hệ quả:

1. **Không có Forward Secrecy:** Nếu kẻ tấn công đã ghi lại các phong bì cũ (từ đường truyền hoặc từ bản sao DB server) và sau này đánh cắp được khóa riêng tĩnh $sk_{\text{sender}}$ hoặc $sk_{\text{recipient}}$, kẻ tấn công tính lại được $Z_i$, suy ra $KW_i$ cho từng tin cũ, mở `wrap_i` lấy $CK$ và giải mã toàn bộ lịch sử tin nhắn đã từng gửi giữa cặp thiết bị đó (trong cùng `keyVersion`).
2. **Không có Post-Compromise Security:** Chừng nào chưa xoay khóa thiết bị (`keyVersion` mới) hoặc thu hồi thiết bị, $Z_i$ không tự thay đổi sau mỗi lượt trò chuyện. Kẻ tấn công giữ được bản sao khóa riêng tĩnh có thể tiếp tục giải mã thụ động mọi tin nhắn mới trong tương lai mà không cần tương tác thêm.

---

## 3. Hướng phát triển: Nâng cấp lên X3DH + Double Ratchet

Để đạt đồng thời **FS** và **PCS** cho trò chuyện bất đồng bộ (người nhận có thể offline khi gửi tin đầu tiên), chuẩn công nghiệp được sử dụng rộng rãi nhất là kết hợp giao thức thỏa thuận khóa **X3DH** *(Extended Triple Diffie-Hellman)* [1] với thuật toán quản lý khóa phiên **Double Ratchet** [2] của Signal.

### 3.1 Sơ đồ kiến trúc X3DH + Double Ratchet

```mermaid
flowchart TD
    subgraph P1["Pha 1: Thỏa thuận khóa bất đồng bộ (X3DH)"]
        BReg["Bob đăng ký Prekey Bundle lên Server<br/>IK_B, SPK_B + Sig(IK_B, SPK_B), tập OPK_B"]
        AFetch["Alice tải Bundle của Bob<br/>Server cấp 1 OPK_B và xóa ngay OPK_B khỏi DB"]
        ADH["Alice sinh khóa tạm thời EK_A và tính 4 phép DH:<br/>DH1 = DH(IK_A, SPK_B)<br/>DH2 = DH(EK_A, IK_B)<br/>DH3 = DH(EK_A, SPK_B)<br/>DH4 = DH(EK_A, OPK_B) nếu có"]
        ASK["SK = KDF(DH1 || DH2 || DH3 || DH4)<br/>Xóa ngay EK_A và các DH trung gian"]
        BReg --> AFetch --> ADH --> ASK
    end

    subgraph P2["Pha 2: Quản lý khóa phiên liên tục (Double Ratchet)"]
        RK0["Khởi tạo Root Key RK_0 từ SK"]
        DHR["DH Ratchet (mỗi lần đổi lượt gửi/nhận)<br/>Sinh cặp DH mới, gửi kèm ratchetPub trong header<br/>(RK_n, CK_0) = KDF_RK(RK_n-1, DH_out)<br/>-> Tạo Post-Compromise Security (PCS)"]
        SYM["Symmetric-key Ratchet (mỗi tin nhắn)<br/>(CK_k+1, MK_k) = KDF_CK(CK_k)<br/>Mã hóa/giải mã AEAD bằng MK_k"]
        DEL["Xóa ngay CK_k và MK_k sau khi dùng<br/>(hoặc lưu tạm MK bị nhảy qua tới MAX_SKIP)<br/>-> Tạo Forward Secrecy (FS)"]
        RK0 --> DHR --> SYM --> DEL
        DEL -->|"Đổi lượt trò chuyện"| DHR
        DEL -->|"Cùng chiều gửi tiếp"| SYM
    end

    ASK --> RK0
```

### 3.2 Nâng cấp từ `wc-e2ee-v1` lên X3DH + Double Ratchet sẽ thay đổi những gì?

| Hạng mục | Hiện tại (`wc-e2ee-v1`) | Sau khi nâng cấp (X3DH + Double Ratchet) |
|---|---|---|
| **Khóa tạm thời (Ephemeral Key — EK)** | Không có; mọi tin dùng chung cặp khóa tĩnh X25519 của thiết bị. | Pha X3DH sinh `EK_A` một lần cho phiên mới; mỗi lượt đổi chiều trong Double Ratchet sinh cặp DH ratchet mới và đính khóa công khai mới vào header tin nhắn. |
| **Signed Prekey (SPK) & One-Time Prekey (OPK)** | Server chỉ lưu 1 bundle khóa công khai dài hạn cho mỗi thiết bị. | Máy nhận định kỳ sinh và tải lên **SPK** (ký bằng Identity Key `IK`, xoay định kỳ ví dụ mỗi tuần) và lô **OPK** (mỗi khóa dùng tối đa 1 lần rồi server xóa ngay để tránh replay X3DH). Cần thêm endpoint upload/refill prekey và cảnh báo cạn OPK. |
| **Chain Key & Message Key** | Sinh `CK` ngẫu nhiên rồi bọc trực tiếp bằng khóa tĩnh `KW`. | Duy trì `Root Key (RK)`, `Sending Chain Key (CK_s)` và `Receiving Chain Key (CK_r)`. Mỗi tin dẫn xuất khóa tin `MK_k` và `CK_{k+1}` qua hàm KDF một chiều (HMAC-SHA256) không thể đảo ngược. |
| **Xóa khóa cũ (Key Deletion)** | Giữ nguyên khóa X25519 dài hạn trên thiết bị để đọc lại lịch sử trên server bất kỳ lúc nào. | **Bắt buộc xóa ngay** `OPK` đã dùng, `CK_k` ngay sau khi sinh `CK_{k+1}`, và `MK_k` ngay sau khi giải mã xong (lưu plaintext đã giải mã vào kho mã hóa cục bộ trên thiết bị thay vì giải mã lại từ ciphertext cũ trên server). |
| **Xử lý tin sai thứ tự / mất gói** | Không phụ thuộc thứ tự vì mỗi phong bì tự chứa wrap giải mã độc lập. | Khi nhận số thứ tự tin $N > N_{\text{expected}}$ trên cùng chuỗi, máy nhận chạy trước Symmetric Ratchet, lưu tạm các `MK` bị bỏ qua vào bảng `skipped_message_keys[(ratchetPub, n)]` với giới hạn cứng `MAX_SKIP` (ví dụ 200–1000 khóa) và TTL hết hạn để chống tấn công cạn bộ nhớ/CPU (DoS). |
| **Quản lý trạng thái & đa thiết bị** | Stateless giữa các tin (chỉ có bộ đếm `senderCounter` đơn điệu). | Stateful theo từng cặp thiết bị *(pairwise session state)* được lưu nguyên tử trong cơ sở dữ liệu cục bộ đã mã hóa; cần cơ chế đồng bộ phiên đa thiết bị (kiểu Signal Sesame) và xử lý xung đột khi hai bên cùng khởi tạo phiên đồng thời. |

> **Lưu ý về mô hình lưu trữ lịch sử:** Khi có Forward Secrecy thực sự, máy nhận không thể giải mã lại các phong bì cũ trên server bằng khóa phiên hiện tại sau khi đã xóa `MK`. Do đó lịch sử hội thoại trên thiết bị phải được lưu cục bộ trong kho mã hóa (ví dụ SQLCipher bảo vệ bằng khóa trong Android Keystore), còn server chỉ đóng vai trò hàng đợi chuyển tiếp *(store-and-forward)* có thời hạn.

---

## 4. Vì sao chưa dùng Hậu lượng tử (PQXDH / PQ3) và MLS (RFC 9420)?

### 4.1 Mật mã hậu lượng tử — PQXDH [3] và Apple PQ3 [4]

- **Bối cảnh đe dọa:** Thuật toán Shor trên máy tính lượng tử quy mô lớn trong tương lai có thể phá vỡ bài toán logarit rời rạc trên đường cong elliptic (X25519, Ed25519), dẫn tới nguy cơ *Harvest Now, Decrypt Later (HNDL)* — thu thập bản mã hôm nay để giải mã sau này. **PQXDH** bổ sung cơ chế đóng gói khóa lai *(hybrid KEM: X25519 + ML-KEM-1024)* ngay ở pha thiết lập phiên; **PQ3** tiến xa hơn bằng cách xoay khóa hậu lượng tử định kỳ ngay trong pha trao đổi tin.
- **Lý do chưa áp dụng trong phiên bản hiện tại:**
  1. **Thứ tự ưu tiên nền tảng:** `wc-e2ee-v1` hiện dùng khóa tĩnh, chưa có FS/PCS cổ điển. Việc triển khai PQXDH chỉ có ý nghĩa đầy đủ khi đi kèm X3DH + Double Ratchet; nếu bỏ qua bước nền tảng mà chỉ ghép KEM sẽ tăng phức tạp nhưng vẫn không giải quyết vấn đề kiến trúc phiên.
  2. **Chi phí kích thước và hiệu năng:** Khóa công khai ML-KEM-1024 (~1.568 byte) và bản mã KEM (~1.568 byte) lớn hơn X25519 (32 byte) gần 50 lần. Với đa thiết bị (tối đa 30 thiết bị/nhóm) hoặc xoay khóa PQ định kỳ kiểu PQ3, kích thước prekey/handshake và độ phức tạp giao thức tăng mạnh.
  3. **Độ chín thư viện trên React Native / Hermes:** Các triển khai ML-KEM (FIPS 203) chạy ổn định, có kiểm toán độc lập và tương thích tốt với kiến trúc React Native / Expo Hermes mà không cần tự duy trì native binding C/Rust vẫn còn hạn chế trong thời gian đồ án.

### 4.2 Messaging Layer Security — MLS (RFC 9420) [5]

- **Mục tiêu của MLS:** MLS chuẩn hóa E2EE nhóm quy mô lớn (hàng trăm đến hàng chục nghìn thành viên/thiết bị) bằng cấu trúc cây nhị phân **TreeKEM**, giảm độ phức tạp cập nhật khóa nhóm từ $O(N)$ xuống $O(\log N)$ đồng thời bảo đảm FS và PCS cho cả nhóm theo từng *epoch*.
- **Lý do chưa áp dụng ở quy mô ≤ 10 người × 3 thiết bị:**
  1. **Quy mô thực tế rất nhỏ ($N \le 30$ thiết bị):** Với tối đa 10 thành viên và 3 thiết bị/người, mỗi tin nhắn chỉ cần tối đa 30 bản bọc khóa `wraps[]` (mỗi wrap ~100 byte). Tổng thời gian tính 30 phép X25519 + HKDF + AES-256-GCM chỉ mất vài mili-giây, kích thước toàn phong bì nhỏ hơn rất nhiều so với giới hạn 256 KiB. Lợi ích tiệm cận $O(\log N)$ của TreeKEM chưa tạo ra khác biệt đáng kể ở $N \le 30$.
  2. **Độ phức tạp vận hành của MLS:** MLS yêu cầu *Delivery Service* sắp xếp thứ tự commit nghiêm ngặt theo epoch, xử lý trạng thái cây không đồng bộ (fork/conflict khi nhiều người cùng cập nhật nhóm), phân tách *Authentication Service* và thường phải tích hợp thư viện Rust/C++ (OpenMLS, MLSpp) qua native bridge.
  3. **So với Sender Keys:** Sender Keys giảm chi phí gửi ổn định xuống $O(1)$, nhưng mỗi lần kick thành viên hoặc thu hồi thiết bị lại phải tạo và phân phối lại toàn bộ chuỗi khóa gửi mới (dễ xảy ra trạng thái lệch epoch). Với $N \le 30$, bọc khóa theo từng tin kết hợp khóa `rosterRevision` + `rosterHash` trong transaction DB cho phép loại bỏ thành viên bị kick ngay lập tức ở tin kế tiếp mà không cần trạng thái chuỗi phức tạp.
- **Ngưỡng chuyển đổi:** Khi sản phẩm mở rộng lên nhóm lớn (> 50–100 thiết bị), cần chuyển sang **MLS (RFC 9420)** thay vì mở rộng per-message key wrap.

---

## 5. Các giới hạn đã biết khác của WhisperChat Secure (MVP)

Ngoài việc chưa có Forward Secrecy / Post-Compromise Security, phiên bản hiện tại có các giới hạn đã biết cần nêu minh bạch khi báo cáo và vận hành demo:

1. **Lộ metadata trên server:** Dù server không đọc được nội dung tin nhắn hay tệp đính kèm, server vẫn biết *ai nhắn cho ai*, danh sách thành viên và thiết bị trong nhóm (`roster`), thời điểm gửi/nhận (`createdAt`), kích thước ciphertext, tần suất trao đổi, địa chỉ IP kết nối và trạng thái trực tuyến (`presence`). Giảm thiểu metadata (như *Sealed Sender*) nằm ngoài phạm vi MVP.
2. **Không thể thu hồi dữ liệu người nhận đã lưu hoặc chụp ngoài ứng dụng:**
   - Tính năng thu hồi tin (trong 10 phút), tự hủy (60 giây – 24 giờ), và kick khỏi nhóm chỉ ngăn tải tiếp từ server và xóa bản hiển thị trên client tuân thủ giao thức.
   - Cơ chế `FLAG_SECURE` chặn chụp/quay màn hình trên Android, nhưng **không thể** ngăn người nhận dùng máy ảnh khác chụp màn hình, sao lưu dữ liệu trên thiết bị đã root, hoặc chỉnh sửa client để giữ lại bản đã giải mã trước đó.
   - Tương tự, một thiết bị offline ác ý hoặc bị chỉnh đồng hồ cục bộ có thể tiếp tục đọc dữ liệu đã cache trước thời điểm hết hạn/thu hồi.
3. **Mất toàn bộ thiết bị đồng nghĩa mất lịch sử:** Để không làm giảm đảm bảo E2EE, khóa riêng thiết bị không được sao lưu lên server và ứng dụng tắt sao lưu hệ thống (`android:allowBackup="false"`). Người dùng mất tất cả thiết bị đã duyệt sẽ không khôi phục được lịch sử cũ; thiết bị mới sau khi được duyệt chỉ nhận được các tin nhắn được commit sau thời điểm thiết bị đó có mặt trong `roster`.
4. **Thông báo đẩy (push) bị chặn khi người dùng force-stop app:** Ứng dụng sử dụng FCM/Expo Push với payload chung (`"Có tin nhắn mới"`, không chứa nội dung hay tên người gửi) khi app ở nền; tuy nhiên theo cơ chế của Android, nếu người dùng chủ động *Force Stop* ứng dụng, hệ điều hành sẽ chặn toàn bộ broadcast/push cho tới khi ứng dụng được mở lại thủ công.
5. **Không quét mã độc nội dung tệp ở server:** Vì tệp đính kèm được mã hóa đầu cuối (`WCFILE1`) trước khi tải lên, server không thể chạy antivirus/malware scanner trên nội dung thật. Ứng dụng kiểm tra dung lượng, allowlist MIME và magic bytes ở máy gửi, đồng thời xóa EXIF/GPS của ảnh trước khi mã hóa, nhưng không thay thế hoàn toàn khả năng kiểm tra mã độc phía thiết bị nhận.
6. **Giới hạn bảo vệ thiết bị đã root / bị xâm phạm khi mở khóa:** Phát hiện root/emulator/debugger chỉ mang tính cảnh báo và ghi audit log (có thể bị công cụ hook vượt qua). Nếu thiết bị đã bị chiếm quyền root và đang ở trạng thái mở khóa, kẻ tấn công có đặc quyền hệ thống vẫn có thể đọc plaintext trong bộ nhớ tiến trình ứng dụng.
7. **Chưa có 2FA/TOTP/CAPTCHA và hạ tầng còn ở quy mô demo LAN:**
   - Hệ thống không khóa vĩnh viễn tài khoản sau nhiều lần đăng nhập sai (để tránh tấn công DoS khóa tài khoản người khác), mà áp dụng rate limit bền vững trên PostgreSQL kèm độ trễ lũy tiến; cơ chế duyệt thiết bị mới bằng thiết bị tin cậy đóng vai trò lớp xác thực thứ hai.
   - Triển khai hiện tại chạy một instance gateway trên mạng LAN bằng Docker Compose với CA nội bộ cho môi trường demo, chưa có cân bằng tải (HA), sao lưu phân tán đa vùng, hay kiểm toán mật mã độc lập.
8. **Người bị kick rồi vào lại:** máy thực hiện việc kick luôn hỏi xác nhận lại. Máy khác trong nhóm chỉ hỏi lại nếu đã tải danh sách thành viên trong lúc người đó vắng mặt; nếu không, người đó vẫn được coi là thành viên đã xác nhận.

---

## 6. Lộ trình phát triển đề xuất

| Giai đoạn | Hạng mục nâng cấp | Mục tiêu bảo mật bổ sung |
|---|---|---|
| **Giai đoạn 1** | Nâng cấp 1-1 sang **X3DH + Double Ratchet** + kho lịch sử cục bộ mã hóa (SQLCipher) | Đạt **Forward Secrecy** và **Post-Compromise Security**; server chỉ chuyển tiếp tạm thời. |
| **Giai đoạn 2** | **Encrypted Backup / Recovery Key** do người dùng giữ (Argon2id + AEAD) & đồng bộ thiết bị mới có kiểm soát | Khắc phục giới hạn mất hết thiết bị = mất lịch sử mà không giao khóa cho server. |
| **Giai đoạn 3** | Tích hợp **MLS (RFC 9420)** cho nhóm quy mô lớn (> 30 thiết bị) | Đạt FS/PCS nhóm với chi phí cập nhật $O(\log N)$. |
| **Giai đoạn 4** | Bổ sung thỏa thuận khóa lai hậu lượng tử (**PQXDH** với ML-KEM / NIST FIPS 203) | Chống thu thập bản mã hôm nay – giải mã bằng máy tính lượng tử tương lai (HNDL). |
| **Giai đoạn 5** | Giảm metadata (Sealed Sender), Key Transparency, hạ tầng HA production và **kiểm toán bảo mật độc lập** | Sẵn sàng vận hành ở quy mô thực tế. |

---

## 7. Tài liệu tham khảo

1. **Signal — X3DH:** M. Marlinspike, T. Perrin, *"The X3DH Key Agreement Protocol"*, Revision 1, Signal Messenger, 2016. https://signal.org/docs/specifications/x3dh/
2. **Signal — Double Ratchet:** T. Perrin, M. Marlinspike, *"The Double Ratchet Algorithm"*, Revision 1, Signal Messenger, 2016. https://signal.org/docs/specifications/doubleratchet/
3. **Signal — PQXDH:** E. Kret, R. Schmidt, *"The PQXDH Key Agreement Protocol"*, Signal Messenger, 2023. https://signal.org/docs/specifications/pqxdh/
4. **Apple — PQ3:** Apple Security Research, *"iMessage with PQ3: The new state of the art in quantum-secure messaging at scale"*, 2024. https://security.apple.com/blog/imessage-pq3/
5. **IETF RFC 9420 — MLS:** R. Barnes, B. Beurdouche, R. Robert, J. Millican, E. Omara, K. Cohn-Gordon, *"The Messaging Layer Security (MLS) Protocol"*, RFC 9420, IETF, 2023. https://www.rfc-editor.org/rfc/rfc9420
6. **RFC 8785 — JCS:** A. Rundgren, B. Jordan, S. Erdtman, *"JSON Canonicalization Scheme (JCS)"*, RFC 8785, IETF, 2020. https://www.rfc-editor.org/rfc/rfc8785
