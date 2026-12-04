import { useState, useEffect } from 'react';
import { FormField } from './FormField';
import { Combobox } from './Combobox';

export interface LocationValue {
  provinceCode: string;
  provinceName: string;
  districtCode: string;
  districtName: string;
  wardCode: string;
  wardName: string;
}

export interface LocationSelectorProps {
  value?: LocationValue;
  onChange?: (value: LocationValue) => void;
  disabled?: boolean;
  provinceLabel?: string;
  districtLabel?: string;
  wardLabel?: string;
}

interface ProvinceItem {
  code: number;
  name: string;
  districts?: DistrictItem[];
}

interface DistrictItem {
  code: number;
  name: string;
  wards?: WardItem[];
}

interface WardItem {
  code: number;
  name: string;
}

export function LocationSelector({
  value,
  onChange,
  disabled = false,
  provinceLabel = 'Tỉnh / Thành phố',
  districtLabel = 'Quận / Huyện',
  wardLabel = 'Phường / Xã'
}: LocationSelectorProps) {
  const [provinces, setProvinces] = useState<ProvinceItem[]>([]);
  const [districts, setDistricts] = useState<DistrictItem[]>([]);
  const [wards, setWards] = useState<WardItem[]>([]);

  const [loadingProvinces, setLoadingProvinces] = useState(false);
  const [loadingDistricts, setLoadingDistricts] = useState(false);
  const [loadingWards, setLoadingWards] = useState(false);

  const [selectedProvinceCode, setSelectedProvinceCode] = useState(value?.provinceCode || '');
  const [selectedDistrictCode, setSelectedDistrictCode] = useState(value?.districtCode || '');
  const [selectedWardCode, setSelectedWardCode] = useState(value?.wardCode || '');

  // Keep internal state in sync with external value
  useEffect(() => {
    if (value) {
      setSelectedProvinceCode(value.provinceCode || '');
      setSelectedDistrictCode(value.districtCode || '');
      setSelectedWardCode(value.wardCode || '');
    }
  }, [value?.provinceCode, value?.districtCode, value?.wardCode]);

  // Fetch provinces on mount
  useEffect(() => {
    let isMounted = true;
    setLoadingProvinces(true);
    fetch('https://provinces.open-api.vn/api/p/')
      .then((res) => res.json())
      .then((data) => {
        if (isMounted && Array.isArray(data)) {
          setProvinces(data);
        }
      })
      .catch((err) => console.error('Failed to fetch provinces:', err))
      .finally(() => {
        if (isMounted) setLoadingProvinces(false);
      });

    return () => {
      isMounted = false;
    };
  }, []);

  // Fetch districts when province changes
  useEffect(() => {
    if (!selectedProvinceCode) {
      setDistricts([]);
      setWards([]);
      return;
    }

    let isMounted = true;
    setLoadingDistricts(true);
    fetch(`https://provinces.open-api.vn/api/p/${selectedProvinceCode}?depth=2`)
      .then((res) => res.json())
      .then((data) => {
        if (isMounted && data && Array.isArray(data.districts)) {
          setDistricts(data.districts);
        }
      })
      .catch((err) => console.error('Failed to fetch districts:', err))
      .finally(() => {
        if (isMounted) setLoadingDistricts(false);
      });

    return () => {
      isMounted = false;
    };
  }, [selectedProvinceCode]);

  // Fetch wards when district changes
  useEffect(() => {
    if (!selectedDistrictCode) {
      setWards([]);
      return;
    }

    let isMounted = true;
    setLoadingWards(true);
    fetch(`https://provinces.open-api.vn/api/d/${selectedDistrictCode}?depth=2`)
      .then((res) => res.json())
      .then((data) => {
        if (isMounted && data && Array.isArray(data.wards)) {
          setWards(data.wards);
        }
      })
      .catch((err) => console.error('Failed to fetch wards:', err))
      .finally(() => {
        if (isMounted) setLoadingWards(false);
      });

    return () => {
      isMounted = false;
    };
  }, [selectedDistrictCode]);

  const handleProvinceChange = (code: string) => {
    const province = provinces.find((p) => String(p.code) === code);
    const pName = province ? province.name : '';
    setSelectedProvinceCode(code);
    setSelectedDistrictCode('');
    setSelectedWardCode('');
    setDistricts([]);
    setWards([]);

    onChange?.({
      provinceCode: code,
      provinceName: pName,
      districtCode: '',
      districtName: '',
      wardCode: '',
      wardName: ''
    });
  };

  const handleDistrictChange = (code: string) => {
    const district = districts.find((d) => String(d.code) === code);
    const dName = district ? district.name : '';
    const province = provinces.find((p) => String(p.code) === selectedProvinceCode);
    const pName = province ? province.name : value?.provinceName || '';

    setSelectedDistrictCode(code);
    setSelectedWardCode('');
    setWards([]);

    onChange?.({
      provinceCode: selectedProvinceCode,
      provinceName: pName,
      districtCode: code,
      districtName: dName,
      wardCode: '',
      wardName: ''
    });
  };

  const handleWardChange = (code: string) => {
    const ward = wards.find((w) => String(w.code) === code);
    const wName = ward ? ward.name : '';
    const district = districts.find((d) => String(d.code) === selectedDistrictCode);
    const dName = district ? district.name : value?.districtName || '';
    const province = provinces.find((p) => String(p.code) === selectedProvinceCode);
    const pName = province ? province.name : value?.provinceName || '';

    setSelectedWardCode(code);

    onChange?.({
      provinceCode: selectedProvinceCode,
      provinceName: pName,
      districtCode: selectedDistrictCode,
      districtName: dName,
      wardCode: code,
      wardName: wName
    });
  };

  const provinceOptions = provinces.map((p) => ({
    value: String(p.code),
    label: p.name
  }));

  const districtOptions = districts.map((d) => ({
    value: String(d.code),
    label: d.name
  }));

  const wardOptions = wards.map((w) => ({
    value: String(w.code),
    label: w.name
  }));

  return (
    <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
      <FormField label={provinceLabel}>
        <Combobox
          options={provinceOptions}
          value={selectedProvinceCode}
          onChange={(val) => handleProvinceChange(val as string)}
          placeholder={loadingProvinces ? 'Đang tải...' : 'Chọn tỉnh / thành'}
          disabled={disabled || loadingProvinces}
        />
      </FormField>

      <FormField label={districtLabel}>
        <Combobox
          options={districtOptions}
          value={selectedDistrictCode}
          onChange={(val) => handleDistrictChange(val as string)}
          placeholder={loadingDistricts ? 'Đang tải...' : 'Chọn quận / huyện'}
          disabled={disabled || !selectedProvinceCode || loadingDistricts}
        />
      </FormField>

      <FormField label={wardLabel}>
        <Combobox
          options={wardOptions}
          value={selectedWardCode}
          onChange={(val) => handleWardChange(val as string)}
          placeholder={loadingWards ? 'Đang tải...' : 'Chọn phường / xã'}
          disabled={disabled || !selectedDistrictCode || loadingWards}
        />
      </FormField>
    </div>
  );
}
