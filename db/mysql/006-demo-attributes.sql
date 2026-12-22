-- Synthetic labels for the local demo only.
SET NAMES utf8mb4;
INSERT INTO sales.product_attributes(product_id,brand,category) VALUES
 ('p01','云杉','输入设备'),('p02','云杉','输入设备'),('p03','星河','显示设备'),
 ('p04','星河','音视频'),('p05','云杉','配件'),('p06','星河','音视频'),('p07','云杉','配件')
ON DUPLICATE KEY UPDATE product_id=product_id;
